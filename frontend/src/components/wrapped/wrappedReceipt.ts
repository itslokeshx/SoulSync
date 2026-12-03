import toast from "react-hot-toast";
import { User, Wrapped2026Data } from "../../types/user";
import { isNative } from "../../utils/platform";

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (!text) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  let trimmed = text;
  while (trimmed.length > 1 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return `${trimmed}…`;
}

function loadCorsImage(url: string, timeoutMs = 2500): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    let settled = false;
    const finish = (val: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
  });
}

async function paintReceiptCanvas(
  data: Wrapped2026Data,
  user: User | null,
  includeCoverImage: boolean,
): Promise<HTMLCanvasElement> {
  if (typeof document !== "undefined" && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready,
      new Promise((r) => setTimeout(r, 400)),
    ]);
  }

  const width = 1080;
  const height = 1350;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");

  // 1. SoulSync black mesh ambient background
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, "#050506");
  bgGrad.addColorStop(0.5, "#08080a");
  bgGrad.addColorStop(1, "#050507");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // SoulSync ambient radial glows (sp-green + purple + indigo)
  const drawGlow = (cx: number, cy: number, r: number, color: string) => {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, color);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  };
  drawGlow(180, 180, 480, "rgba(29, 185, 84, 0.16)");
  drawGlow(920, 260, 460, "rgba(168, 85, 247, 0.14)");
  drawGlow(540, 1180, 520, "rgba(99, 102, 241, 0.10)");

  // 2. Main Editorial Receipt Card Surface
  const cardX = 64;
  const cardY = 64;
  const cardW = width - 128;
  const cardH = height - 128;

  roundRectPath(ctx, cardX, cardY, cardW, cardH, 40);
  ctx.fillStyle = "#0c0c0e";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.stroke();

  const innerLeft = cardX + 56;
  const innerRight = cardX + cardW - 56;
  const innerWidth = innerRight - innerLeft;

  // Header kicker & user handle
  ctx.fillStyle = "#1db954";
  ctx.font = '600 20px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText("SOULSYNC · YEAR IN SOUND · 2026", innerLeft, cardY + 78);

  const identity = user?.username
    ? `@${user.username}`
    : user?.name || "Listener";
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
  ctx.fillText(truncateText(ctx, identity.toUpperCase(), 320), innerRight, cardY + 78);
  ctx.textAlign = "left";

  // Top hairline divider
  ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(innerLeft, cardY + 106);
  ctx.lineTo(innerRight, cardY + 106);
  ctx.stroke();

  // Hero Editorial Title
  ctx.fillStyle = "#ffffff";
  ctx.font = '400 74px "Newsreader", Georgia, serif';
  ctx.fillText("2026 Wrapped", innerLeft, cardY + 198);

  // Persona pill
  const personaText = data.listeningPersona?.title || "Velvet Curator";
  ctx.font = '500 21px "JetBrains Mono", ui-monospace, monospace';
  const pillW = Math.min(innerWidth, ctx.measureText(personaText.toUpperCase()).width + 44);
  roundRectPath(ctx, innerLeft, cardY + 228, pillW, 46, 23);
  ctx.fillStyle = "rgba(29, 185, 84, 0.12)";
  ctx.fill();
  ctx.strokeStyle = "rgba(29, 185, 84, 0.3)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = "#1db954";
  ctx.fillText(personaText.toUpperCase(), innerLeft + 22, cardY + 258);

  // 3. Featured #1 Track Box
  const trackBoxY = cardY + 314;
  const trackBoxH = 228;
  roundRectPath(ctx, innerLeft, trackBoxY, innerWidth, trackBoxH, 28);
  ctx.fillStyle = "rgba(255, 255, 255, 0.03)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const topTrack = data.topTracks[0];
  const artSize = 168;
  const artX = innerLeft + 30;
  const artY = trackBoxY + 30;

  let coverImg: HTMLImageElement | null = null;
  if (includeCoverImage && topTrack?.coverUrl) {
    coverImg = await loadCorsImage(topTrack.coverUrl);
  }

  ctx.save();
  roundRectPath(ctx, artX, artY, artSize, artSize, 20);
  ctx.clip();
  if (coverImg) {
    ctx.drawImage(coverImg, artX, artY, artSize, artSize);
  } else {
    const artGrad = ctx.createLinearGradient(artX, artY, artX + artSize, artY + artSize);
    artGrad.addColorStop(0, "#141414");
    artGrad.addColorStop(1, "#060606");
    ctx.fillStyle = artGrad;
    ctx.fillRect(artX, artY, artSize, artSize);
    // Minimal vinyl glyph
    ctx.beginPath();
    ctx.arc(artX + artSize / 2, artY + artSize / 2, 52, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(artX + artSize / 2, artY + artSize / 2, 16, 0, Math.PI * 2);
    ctx.fillStyle = "#1db954";
    ctx.fill();
  }
  ctx.restore();

  const metaX = artX + artSize + 32;
  const metaMaxW = innerRight - metaX - 28;
  ctx.fillStyle = "#1db954";
  ctx.font = '600 18px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText("TOP TRACK · #01", metaX, artY + 32);

  ctx.fillStyle = "#ffffff";
  ctx.font = '500 40px "Newsreader", Georgia, serif';
  ctx.fillText(
    truncateText(ctx, topTrack?.title || "No tracks logged yet", metaMaxW),
    metaX,
    artY + 86,
  );

  ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
  ctx.font = '400 24px "Inter", system-ui, sans-serif';
  ctx.fillText(
    truncateText(ctx, topTrack?.artist || "Start listening in SoulSync", metaMaxW),
    metaX,
    artY + 124,
  );

  if (topTrack?.playCount) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.4)";
    ctx.font = '500 18px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(
      `${topTrack.playCount} ${topTrack.playCount === 1 ? "PLAY" : "PLAYS"} IN 2026`,
      metaX,
      artY + 158,
    );
  }

  // 4. 2x2 Key Metrics Grid
  const gridY = trackBoxY + trackBoxH + 34;
  const gap = 22;
  const cellW = (innerWidth - gap) / 2;
  const cellH = 148;

  const totalHoursLabel = data.insights?.totalHoursFormatted
    ? `${data.insights.totalHoursFormatted} (${data.totalMinutes.toLocaleString()} mins)`
    : `${data.totalMinutes.toLocaleString()} mins`;
  const metrics = [
    {
      label: "LISTEN TIME",
      value: data.insights?.totalHoursFormatted || `${data.totalMinutes.toLocaleString()}m`,
      sub: `${data.totalTracksPlayed.toLocaleString()} plays · ${data.insights?.likedSongsCount ?? 0} liked`,
    },
    {
      label: "PEAK MONTH",
      value: data.peakMonth?.month || "—",
      sub: data.insights?.longestStreakDays
        ? `${data.insights.longestStreakDays}d streak · ${(data.peakMonth?.minutes || 0).toLocaleString()}m peak`
        : `${(data.peakMonth?.minutes || 0).toLocaleString()} mins listened`,
    },
    {
      label: "TOP ARTIST",
      value: data.topArtists[0]?.name || "—",
      sub: data.topArtists[0]
        ? `${data.topArtists[0].playCount} plays (${totalHoursLabel.split(" ")[0]})`
        : "No artist data yet",
    },
    {
      label: "TOP LANGUAGE",
      value: data.topLanguages[0]?.language || "—",
      sub: data.topLanguages[0]
        ? `${data.topLanguages[0].percentage}% of streams`
        : "Sonic signature",
    },
  ];

  metrics.forEach((m, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const x = innerLeft + col * (cellW + gap);
    const y = gridY + row * (cellH + gap);

    roundRectPath(ctx, x, y, cellW, cellH, 24);
    ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
    ctx.font = '500 17px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(m.label, x + 26, y + 40);

    ctx.fillStyle = "#ffffff";
    ctx.font = '500 36px "Newsreader", Georgia, serif';
    ctx.fillText(truncateText(ctx, m.value, cellW - 52), x + 26, y + 90);

    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    ctx.font = '400 19px "Inter", system-ui, sans-serif';
    ctx.fillText(truncateText(ctx, m.sub, cellW - 52), x + 26, y + 122);
  });

  // 5. Heavy Rotation List (Top 3 Artists / Tracks receipt lines)
  const listY = gridY + cellH * 2 + gap + 42;
  ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
  ctx.font = '500 18px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText("HEAVY ROTATION · TOP ARTISTS", innerLeft, listY);

  const artistsToShow = data.topArtists.slice(0, 4);
  if (artistsToShow.length === 0) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
    ctx.font = '400 22px "Inter", system-ui, sans-serif';
    ctx.fillText("Play music to populate your 2026 rotation.", innerLeft, listY + 46);
  } else {
    artistsToShow.forEach((artist, i) => {
      const rowY = listY + 48 + i * 48;
      ctx.fillStyle = "rgba(255, 255, 255, 0.4)";
      ctx.font = '500 19px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(`0${i + 1}`, innerLeft, rowY);

      ctx.fillStyle = "#ffffff";
      ctx.font = '500 24px "Inter", system-ui, sans-serif';
      ctx.fillText(truncateText(ctx, artist.name, innerWidth - 190), innerLeft + 52, rowY);

      ctx.textAlign = "right";
      ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
      ctx.font = '500 18px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(`${artist.playCount} PLAYS`, innerRight, rowY);
      ctx.textAlign = "left";
    });
  }

  // 6. Receipt perforated footer
  const footerLineY = cardY + cardH - 86;
  ctx.save();
  ctx.setLineDash([8, 8]);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(innerLeft, footerLineY);
  ctx.lineTo(innerRight, footerLineY);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
  ctx.font = '500 18px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText("SOULSYNC.APP // 2026 EDITION", innerLeft, footerLineY + 44);
  ctx.textAlign = "right";
  ctx.fillStyle = "#1db954";
  ctx.fillText("VERIFIED LISTENING ARCHIVE", innerRight, footerLineY + 44);
  ctx.textAlign = "left";

  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode PNG"));
      }, "image/png");
    } catch (err) {
      reject(err);
    }
  });
}

export async function renderWrappedReceiptBlob(
  data: Wrapped2026Data,
  user: User | null,
): Promise<Blob> {
  try {
    const canvas = await paintReceiptCanvas(data, user, true);
    return await canvasToBlob(canvas);
  } catch {
    // Retry without external album image in case WebView tainted canvas
    const fallbackCanvas = await paintReceiptCanvas(data, user, false);
    return await canvasToBlob(fallbackCanvas);
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.split(",")[1] || "");
    };
    reader.onerror = () => reject(reader.error || new Error("Read failed"));
    reader.readAsDataURL(blob);
  });
}

export async function saveWrappedReceiptImage(
  data: Wrapped2026Data,
  user: User | null,
): Promise<void> {
  const blob = await renderWrappedReceiptBlob(data, user);

  if (isNative()) {
    try {
      const { Filesystem, Directory } = await import("@capacitor/filesystem");
      try {
        const perm = await Filesystem.checkPermissions();
        if (perm.publicStorage !== "granted") {
          await Filesystem.requestPermissions();
        }
      } catch {
        // Proceed — scoped Documents write often works without legacy storage permission
      }
      const base64 = await blobToBase64(blob);
      const fileName = `SoulSync-2026-Wrapped-${Date.now()}.png`;
      await Filesystem.writeFile({
        path: `SoulSync/${fileName}`,
        data: base64,
        directory: Directory.Documents,
        recursive: true,
      });
      toast.success("Saved to Documents/SoulSync");
      return;
    } catch {
      // Fall through to browser download / share
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "soulsync-2026-wrapped.png";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success("Saved 2026 Wrapped image");
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
}

export async function shareWrappedSummary(
  data: Wrapped2026Data,
  user: User | null,
): Promise<void> {
  const topTrack = data.topTracks[0];
  const topArtist = data.topArtists[0];
  const totalHrsText = data.insights?.totalHoursFormatted
    ? `${data.insights.totalHoursFormatted} (${data.totalMinutes.toLocaleString()} mins)`
    : `${data.totalMinutes.toLocaleString()} minutes synced`;
  const lines = [
    `${user?.name ? `${user.name}'s` : "My"} SoulSync 2026 Wrapped`,
    `• ${totalHrsText} · ${data.totalTracksPlayed.toLocaleString()} plays`,
    topTrack ? `• #1 Track: ${topTrack.title} — ${topTrack.artist}` : null,
    topArtist ? `• #1 Artist: ${topArtist.name}` : null,
    `• Persona: ${data.listeningPersona.title}`,
  ].filter(Boolean);
  const shareText = lines.join("\n");

  if (typeof navigator !== "undefined" && navigator.share) {
    try {
      const blob = await renderWrappedReceiptBlob(data, user);
      const file = new File([blob], "soulsync-2026-wrapped.png", {
        type: "image/png",
      });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: "SoulSync 2026 Wrapped",
          text: shareText,
          files: [file],
        });
        return;
      }
    } catch (err: any) {
      if (err?.name === "AbortError") return;
    }

    try {
      await navigator.share({
        title: "SoulSync 2026 Wrapped",
        text: shareText,
      });
      return;
    } catch (err: any) {
      if (err?.name === "AbortError") return;
    }
  }

  try {
    await navigator.clipboard.writeText(shareText);
    toast.success("2026 Wrapped summary copied!");
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = shareText;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
    toast.success("2026 Wrapped summary copied!");
  }
}
