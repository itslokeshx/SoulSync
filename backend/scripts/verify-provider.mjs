import express from "express";
import assert from "node:assert/strict";
import searchRoutes from "../dist/routes/search.js";
import radioRoutes from "../dist/routes/radio.js";
import losslessRoutes from "../dist/routes/lossless.js";
import * as jio from "../dist/services/jiosaavn.js";

const app = express();
app.use(express.json());
app.use("/api/search", searchRoutes);
app.use("/api/radio", radioRoutes);
app.use("/api/lossless", losslessRoutes);

const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});

const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

try {
  // 1. Failing liked/recent ID resolution + CDN audio HEAD
  const streamRes = await fetch(`${base}/api/search/stream-url?id=kRNFjEMy`);
  assert.equal(streamRes.status, 200, "stream-url status should be 200");
  const streamData = await streamRes.json();
  assert.ok(streamData.streamUrl?.startsWith("http"), "streamUrl missing");
  assert.ok(
    Array.isArray(streamData.downloadUrl) && streamData.downloadUrl.length >= 4,
    "downloadUrl array missing",
  );
  assert.equal(streamData.song?.id, "kRNFjEMy");
  assert.ok(streamData.song?.album, "album should be populated");
  assert.ok(streamData.song?.duration > 0, "duration should be > 0");
  const head = await fetch(streamData.streamUrl, { method: "HEAD" });
  assert.equal(head.status, 200, "decrypted CDN audio URL must return 200");
  console.log("[PASS] /api/search/stream-url?id=kRNFjEMy ->", streamData.song.name, "| CDN HEAD:", head.status);

  // 2. Song lookup endpoint
  const songRes = await fetch(`${base}/api/search/song?id=kRNFjEMy`);
  assert.equal(songRes.status, 200);
  const songData = await songRes.json();
  assert.equal(songData?.id, "kRNFjEMy");
  console.log("[PASS] /api/search/song?id=kRNFjEMy ->", songData.name);

  // 3. Radio start from recent/liked seed
  const radioRes = await fetch(`${base}/api/radio/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seedSongId: "kRNFjEMy" }),
  });
  assert.equal(radioRes.status, 200, "radio/start should return 200");
  const radioData = await radioRes.json();
  assert.ok(Array.isArray(radioData.songs) && radioData.songs.length >= 1);
  console.log("[PASS] /api/radio/start ->", radioData.songs.length, "songs");

  // 4. Primary search + artists + albums
  const searchRes = await fetch(`${base}/api/search?q=kesariya&limit=5`);
  assert.equal(searchRes.status, 200);
  const searchData = await searchRes.json();
  assert.ok(searchData.songs?.length > 0 && searchData.songs[0].streamUrl, "search songs need streamUrl");
  console.log("[PASS] /api/search?q=kesariya ->", searchData.songs.length, "songs, artists:", searchData.artists?.length, "albums:", searchData.albums?.length);

  // 5. Smart search
  const smartRes = await fetch(`${base}/api/search/smart?q=arijit%20singh`);
  assert.equal(smartRes.status, 200);
  const smartData = await smartRes.json();
  assert.ok(smartData.songs?.length > 0, "smart search should return songs");
  console.log("[PASS] /api/search/smart ->", smartData.songs.length, "songs");

  // 6. Related songs
  const relatedRes = await fetch(`${base}/api/search/related?songId=kRNFjEMy&limit=5`);
  assert.equal(relatedRes.status, 200);
  const relatedData = await relatedRes.json();
  assert.ok(relatedData.songs?.length > 0 && relatedData.songs[0].streamUrl, "related songs should return playable tracks");
  console.log("[PASS] /api/search/related?songId=kRNFjEMy ->", relatedData.songs.length, "songs");

  // 7. Lossless / high-quality stream route
  const losslessRes = await fetch(`${base}/api/lossless/stream?title=Kesariya&artist=Arijit%20Singh`);
  assert.equal(losslessRes.status, 200);
  const losslessData = await losslessRes.json();
  assert.ok(losslessData.success && losslessData.streamUrl?.startsWith("http"));
  console.log("[PASS] /api/lossless/stream ->", losslessData.quality);

  // 8. Service methods
  const batch = await jio.getSongsDetailsBatch(["kRNFjEMy", "KGfDrbWe"]);
  assert.equal(batch.length, 2);
  console.log("[PASS] getSongsDetailsBatch ->", batch.map((s) => s.id));

  const album = await jio.getAlbumDetails("81429928");
  assert.ok(album && album.songs?.length > 0);
  console.log("[PASS] getAlbumDetails ->", album.name, album.songs.length, "songs");

  const artist = await jio.getArtistDetails("459320");
  assert.ok(artist && artist.name && artist.albums?.length > 0);
  console.log("[PASS] getArtistDetails ->", artist.name, "albums:", artist.albums.length);

  const artistSongs = await jio.fetchArtistSongs("459320", 0, 1);
  assert.ok(artistSongs.length > 0 && artistSongs[0].streamUrl);
  console.log("[PASS] fetchArtistSongs ->", artistSongs.length, "songs");

  const plSongs = await jio.getPlaylistSongs("1167751266");
  assert.ok(plSongs.length > 0 && plSongs[0].streamUrl);
  console.log("[PASS] getPlaylistSongs ->", plSongs.length, "songs");

  const sugg = await jio.getSuggestions("U3wEEo6F", 5);
  assert.ok(sugg.length > 0 && sugg[0].streamUrl);
  console.log("[PASS] getSuggestions ->", sugg.length, "songs");

  const top = await jio.getTopSearches();
  assert.ok(top.length > 0);
  console.log("[PASS] getTopSearches ->", top.length, "items");

  console.log("\nALL PROVIDER & PLAYBACK CONTRACT CHECKS PASSED");
} finally {
  server.close();
}
