import Groq from "groq-sdk";

interface KeyState {
  key: string;
  index: number;
  uses: number;
  errors: number;
  lastErrorTime: number;
  rateLimitedUntil: number;
  isInvalid?: boolean;
}

export interface GroqCallOptions {
  expectJson?: boolean;
  reasoningEffort?: "low" | "medium" | "high";
}

const DEFAULT_FALLBACK_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile",
];

function isReasoningModel(model: string): boolean {
  return /gpt-oss|deepseek-r1|qwq/i.test(model);
}

function extractResponseContent(raw: string, preferJson: boolean): string {
  let cleaned = raw
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  if (!preferJson && !cleaned.startsWith("{") && !cleaned.startsWith("[")) {
    return cleaned;
  }

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  const firstBracket = cleaned.indexOf("[");
  const lastBracket = cleaned.lastIndexOf("]");

  if (
    firstBrace !== -1 &&
    lastBrace !== -1 &&
    lastBrace > firstBrace &&
    (firstBracket === -1 || firstBrace < firstBracket)
  ) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  } else if (
    firstBracket !== -1 &&
    lastBracket !== -1 &&
    lastBracket > firstBracket
  ) {
    cleaned = cleaned.substring(firstBracket, lastBracket + 1);
  }

  return cleaned;
}

const MODEL_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

class GroqKeyManager {
  private keys: KeyState[] = [];
  private roundRobinIndex = 0;
  private unavailableModels = new Map<string, number>(); // model -> openUntil timestamp
  private discoveredModels: { models: string[]; fetchedAt: number } | null = null;

  constructor() {
    const envKeys = [
      process.env.GROQ_KEY_1,
      process.env.GROQ_KEY_2,
      process.env.GROQ_KEY_3,
      process.env.GROQ_KEY_4,
      process.env.GROQ_KEY_5,
      process.env.GROQ_API_KEY,
    ].filter(Boolean) as string[];

    const uniqueKeys = Array.from(new Set(envKeys.map((k) => k.trim()).filter(Boolean)));
    this.keys = uniqueKeys.map((key, i) => ({
      key,
      index: i,
      uses: 0,
      errors: 0,
      lastErrorTime: 0,
      rateLimitedUntil: 0,
    }));

    console.log(`[Groq] Initialized with ${this.keys.length} API key(s)`);
    if (this.keys.length === 0) {
      console.warn("[Groq] No API keys configured");
    }
  }

  hasAnyKey(): boolean {
    return this.keys.some((k) => !k.isInvalid);
  }

  /** Pick the best available key using round-robin with health checks */
  private pickKey(): KeyState | null {
    if (this.keys.length === 0) return null;

    const now = Date.now();
    const cooldownMs = 10 * 60 * 1000;

    for (let attempt = 0; attempt < this.keys.length; attempt++) {
      const idx = this.roundRobinIndex % this.keys.length;
      this.roundRobinIndex++;
      const ks = this.keys[idx];

      if (ks.isInvalid || ks.rateLimitedUntil > now) continue;

      if (ks.errors > 0 && now - ks.lastErrorTime > cooldownMs) {
        ks.errors = 0;
      }

      if (ks.errors >= 3) continue;

      return ks;
    }

    const validKeys = this.keys.filter((k) => !k.isInvalid);
    if (validKeys.length === 0) return null;

    const sorted = [...validKeys].sort(
      (a, b) => a.lastErrorTime - b.lastErrorTime,
    );
    sorted[0].errors = 0;
    return sorted[0];
  }

  private getCandidateModels(): string[] {
    const now = Date.now();
    const rawList = [
      process.env.GROQ_MODEL,
      ...DEFAULT_FALLBACK_MODELS,
      ...(this.discoveredModels && now - this.discoveredModels.fetchedAt < MODEL_CACHE_TTL_MS
        ? this.discoveredModels.models
        : []),
    ]
      .map((m) => m?.trim())
      .filter((m): m is string => Boolean(m));

    return Array.from(new Set(rawList)).filter((model) => {
      const openUntil = this.unavailableModels.get(model);
      return !openUntil || now >= openUntil;
    });
  }

  private async discoverModels(client: Groq): Promise<string[]> {
    try {
      const list = await client.models.list();
      const chatModels = (list.data || [])
        .map((m) => m.id)
        .filter(
          (id) =>
            id &&
            !/whisper|guard|tts|orpheus|safeguard|embed|allam/i.test(id),
        );

      if (chatModels.length > 0) {
        // Prefer larger/general instruct/oss models first
        chatModels.sort((a, b) => {
          const score = (id: string) =>
            id.includes("120b") ? 4 : id.includes("70b") ? 3 : id.includes("27b") || id.includes("32b") ? 2 : 1;
          return score(b) - score(a);
        });
        this.discoveredModels = { models: chatModels, fetchedAt: Date.now() };
        return chatModels;
      }
    } catch {
      // Non-fatal; rely on static fallbacks
    }
    return [];
  }

  reportError(key: string, isRateLimit = false): void {
    const ks = this.keys.find((k) => k.key === key);
    if (ks) {
      ks.errors++;
      ks.lastErrorTime = Date.now();
      if (isRateLimit) {
        ks.rateLimitedUntil = Date.now() + 60_000;
      }
    }
  }

  reportSuccess(key: string): void {
    const ks = this.keys.find((k) => k.key === key);
    if (ks) {
      ks.errors = 0;
      ks.rateLimitedUntil = 0;
    }
  }

  private async requestModelCompletion(
    client: Groq,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    maxTokens: number,
    options: GroqCallOptions,
    includeExtras: boolean,
  ) {
    const body = {
      model,
      messages: [
        { role: "system" as const, content: systemPrompt },
        { role: "user" as const, content: userPrompt },
      ],
      max_tokens: maxTokens,
      temperature: 0.3,
      stream: false as const,
      ...(includeExtras && options.expectJson
        ? { response_format: { type: "json_object" as const } }
        : {}),
      ...(includeExtras && isReasoningModel(model)
        ? { reasoning_effort: options.reasoningEffort ?? "low" }
        : {}),
    };

    return client.chat.completions.create(body);
  }

  async callWithFallback(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 1000,
    options: GroqCallOptions = {},
  ): Promise<string> {
    const deadline = Date.now() + 45_000;
    let lastError: Error | null = null;
    const triedKeys = new Set<string>();
    let discoveryDone = false;

    for (let i = 0; i < this.keys.length; i++) {
      if (Date.now() >= deadline) break;

      const ks = this.pickKey();
      if (!ks) break;

      if (triedKeys.has(ks.key)) continue;
      triedKeys.add(ks.key);

      const client = new Groq({
        apiKey: ks.key,
        timeout: 15_000,
        maxRetries: 0,
      });
      let candidateModels = this.getCandidateModels();
      if (candidateModels.length === 0 && !discoveryDone) {
        discoveryDone = true;
        candidateModels = await this.discoverModels(client);
      }

      for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
        if (Date.now() >= deadline) break;
        const model = candidateModels[mIdx];
        try {
          let completion;
          try {
            completion = await this.requestModelCompletion(
              client,
              model,
              systemPrompt,
              userPrompt,
              maxTokens,
              options,
              true,
            );
          } catch (firstErr: any) {
            const firstMsg = firstErr?.message || "";
            const isUnsupportedExtra =
              firstErr?.status === 400 &&
              /reasoning_effort|response_format|json_object/i.test(firstMsg);
            if (!isUnsupportedExtra) throw firstErr;
            completion = await this.requestModelCompletion(
              client,
              model,
              systemPrompt,
              userPrompt,
              maxTokens,
              options,
              false,
            );
          }

          const choice = completion.choices[0];
          const content = choice?.message?.content || "";
          const finishReason = choice?.finish_reason || "unknown";
          const cleaned = extractResponseContent(
            content,
            Boolean(options.expectJson),
          );

          if (!cleaned) {
            console.warn(
              `[Groq] Model "${model}" returned empty content (finish_reason=${finishReason}), trying next model`,
            );
            lastError = new Error(
              `Empty response from ${model} (finish_reason=${finishReason})`,
            );
            continue;
          }

          if (options.expectJson) {
            try {
              JSON.parse(cleaned);
            } catch {
              console.warn(
                `[Groq] Model "${model}" returned invalid/truncated JSON (finish_reason=${finishReason}), trying next model`,
              );
              lastError = new Error(
                `Invalid JSON from ${model} (finish_reason=${finishReason})`,
              );
              continue;
            }
          }

          this.reportSuccess(ks.key);
          ks.uses++;
          return cleaned;
        } catch (err) {
          const errMsg = (err as any)?.message || "";
          const status = (err as any)?.status;
          const isModelMissing =
            status === 404 ||
            errMsg.includes("model_not_found") ||
            errMsg.includes("model_decommissioned") ||
            errMsg.includes("does not exist");

          if (isModelMissing) {
            console.warn(
              `[Groq] Model "${model}" unavailable (${status || "404"}) — caching skip for 1h and switching model`,
            );
            this.unavailableModels.set(model, Date.now() + MODEL_CACHE_TTL_MS);
            if (!discoveryDone) {
              discoveryDone = true;
              const liveModels = await this.discoverModels(client);
              let added = 0;
              for (const lm of liveModels) {
                if (
                  added < 2 &&
                  !candidateModels.includes(lm) &&
                  !this.unavailableModels.has(lm)
                ) {
                  candidateModels.push(lm);
                  added++;
                }
              }
            }
            lastError = err as Error;
            continue; // try next model on same healthy key!
          }

          const isRateLimit =
            status === 429 ||
            errMsg.includes("rate_limit") ||
            errMsg.includes("429") ||
            errMsg.includes("quota");

          const isInvalid =
            status === 401 ||
            errMsg.includes("401") ||
            errMsg.includes("invalid_api_key");
          if (isInvalid) {
            ks.isInvalid = true;
            console.error(`[Groq] Key #${ks.index + 1} is PERMANENTLY INVALID (401).`);
          }

          this.reportError(ks.key, isRateLimit);
          lastError = err as Error;
          console.error(
            `[Groq] Key #${ks.index + 1} failed${isRateLimit ? " (rate limited)" : ""}, trying next: ${errMsg}`,
          );
          break; // switch to next key
        }
      }
    }

    throw lastError || new Error("All Groq keys failed");
  }
}

export const groqManager = new GroqKeyManager();
