import { ImportResult } from "./types.js";

function cleanYoutubeTitle(title: string): string {
    return title
        .replace(/\s*\(Official.*?\)/gi, "")
        .replace(/\s*\[Official.*?\]/gi, "")
        .replace(/\s*\(Lyric.*?\)/gi, "")
        .replace(/\s*\[Lyric.*?\]/gi, "")
        .replace(/\s*\(Audio.*?\)/gi, "")
        .replace(/\s*\[Audio.*?\]/gi, "")
        .replace(/\s*\(Music Video\)/gi, "")
        .replace(/\s*\(Video Song\)/gi, "")
        .replace(/\s*\|.*$/, "")
        .trim();
}

function cleanYoutubeArtist(raw: string): string {
    return raw
        .replace(/\s*-\s*Topic$/i, "")
        .replace(/^and\s+/i, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * YouTube / YouTube Music playlist importer.
 *
 * Strategy:
 * 1. Scrape the regular youtube.com/playlist page (which embeds `ytInitialData`)
 * 2. Parse both `lockupViewModel` (current YouTube layout) and legacy
 *    `playlistVideoListRenderer` / `playlistVideoRenderer` entries.
 */
export async function importYoutubeMusicPlaylist(
    _url: string,
    playlistId: string,
): Promise<ImportResult> {
    const ytUrl = `https://www.youtube.com/playlist?list=${playlistId}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
        const res = await fetch(ytUrl, {
            signal: controller.signal,
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                "Accept-Language": "en-US,en;q=0.9",
                Accept: "text/html",
            },
        });
        clearTimeout(timer);

        const html = await res.text();

        const ytDataMatch = html.match(
            /var\s+ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/,
        );

        if (!ytDataMatch) {
            throw new Error(
                "Could not read playlist data. Make sure the playlist is public.",
            );
        }

        const ytData = JSON.parse(ytDataMatch[1]);
        const songs: string[] = [];
        let playlistName = "YouTube Playlist";
        let firstThumb: string | null = null;

        const addTrack = (rawTitle: string, rawArtist: string) => {
            if (
                !rawTitle ||
                rawTitle.includes("[Deleted video]") ||
                rawTitle.includes("[Private video]")
            ) {
                return;
            }
            const title = cleanYoutubeTitle(rawTitle);
            if (!title) return;
            const artist = cleanYoutubeArtist(rawArtist);
            // If title already contains "Title - Artist", keep it as-is for parseSongLine
            if (artist && !title.includes(" - ") && !title.toLowerCase().includes(artist.toLowerCase())) {
                songs.push(`${title} - ${artist}`);
            } else {
                songs.push(title);
            }
        };

        const extractFromItems = (items: any[]) => {
            for (const item of items) {
                // Layout 1: Modern lockupViewModel
                const lockup = item?.lockupViewModel;
                if (lockup) {
                    const metaVm = lockup?.metadata?.lockupMetadataViewModel;
                    const title = metaVm?.title?.content || "";
                    const metaRows =
                        metaVm?.metadata?.contentMetadataViewModel?.metadataRows || [];
                    const firstRowParts = metaRows[0]?.metadataParts || [];
                    const artistParts = firstRowParts
                        .map((p: any) => cleanYoutubeArtist(p?.text?.content || ""))
                        .filter(Boolean);
                    const artist = artistParts.join(", ");

                    if (!firstThumb) {
                        const sources =
                            lockup?.contentImage?.thumbnailViewModel?.image?.sources || [];
                        firstThumb = sources[sources.length - 1]?.url || null;
                    }

                    addTrack(title, artist);
                    continue;
                }

                // Layout 2: Legacy playlistVideoListRenderer
                const plRenderer = item?.playlistVideoListRenderer;
                if (plRenderer) {
                    for (const v of plRenderer?.contents || []) {
                        const vid = v?.playlistVideoRenderer;
                        if (!vid) continue;
                        const title = vid?.title?.runs?.[0]?.text || "";
                        const artist = vid?.shortBylineText?.runs?.[0]?.text || "";
                        addTrack(title, artist);
                    }
                    continue;
                }

                // Layout 3: Direct playlistVideoRenderer
                if (item?.playlistVideoRenderer) {
                    const vid = item.playlistVideoRenderer;
                    const title = vid?.title?.runs?.[0]?.text || "";
                    const artist = vid?.shortBylineText?.runs?.[0]?.text || "";
                    addTrack(title, artist);
                }
            }
        };

        const tabs =
            ytData?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];

        for (const tab of tabs) {
            const content = tab?.tabRenderer?.content || {};
            const sections = content?.sectionListRenderer?.contents || [];

            for (const section of sections) {
                const items = section?.itemSectionRenderer?.contents || [];
                extractFromItems(items);
                if (section?.playlistVideoListRenderer) {
                    extractFromItems([section]);
                }
            }
        }

        const header =
            ytData?.metadata?.playlistMetadataRenderer?.title ||
            ytData?.microformat?.microformatDataRenderer?.title;
        if (header) playlistName = header;

        if (!header) {
            const sidebar =
                ytData?.sidebar?.playlistSidebarRenderer?.items?.[0]
                    ?.playlistSidebarPrimaryInfoRenderer?.title?.runs?.[0]?.text;
            if (sidebar) playlistName = sidebar;
        }

        const thumb =
            ytData?.microformat?.microformatDataRenderer?.thumbnail?.thumbnails?.slice(
                -1,
            )?.[0]?.url || firstThumb;

        if (songs.length === 0) {
            throw new Error(
                "No songs found. Make sure the playlist is public and not empty.",
            );
        }

        return {
            platform: "youtube_music",
            name: playlistName,
            image: thumb,
            songNames: songs,
            count: songs.length,
            success: true,
        };
    } catch (err: any) {
        clearTimeout(timer);
        if (err.name === "AbortError") {
            throw new Error("Request timed out. YouTube may be slow — try again.");
        }
        throw err;
    }
}
