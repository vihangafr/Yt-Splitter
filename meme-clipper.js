// meme-clipper.js  (CommonJS)
// Usage: GEMINI_API_KEY=xxxx node meme-clipper.js ./video.mp4
//
// Setup:
//   npm i @google/genai
//   ffmpeg install කරලා PATH එකේ තියෙන්න ඕන (ffmpeg -version)

const { GoogleGenAI, createUserContent, createPartFromUri, Type } = require("@google/genai");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash"; // AI Studio එකේ free tier model එකක්
const PAD_BEFORE = 1; // seconds - clip එකට කලින් extra
const PAD_AFTER = 1;  // seconds - clip එකට පස්සේ extra

const inputPath = process.argv[2];
if (!API_KEY) throw new Error("GEMINI_API_KEY env variable එක set කරන්න");
if (!inputPath || !fs.existsSync(inputPath)) throw new Error("Usage: node meme-clipper.js <video.mp4>");

const ai = new GoogleGenAI({ apiKey: API_KEY });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return { ".mp4": "video/mp4", ".mkv": "video/x-matroska", ".webm": "video/webm", ".mov": "video/quicktime" }[ext] || "video/mp4";
}

// "MM:SS" හෝ "HH:MM:SS" -> seconds
function toSeconds(t) {
  if (typeof t === "number") return t;
  const parts = String(t).trim().split(":").map(Number);
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function cutClip(src, start, end, out) {
  return new Promise((resolve, reject) => {
    const args = [
      "-y", "-ss", String(start), "-i", src, "-t", String(end - start),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", out,
    ];
    execFile("ffmpeg", args, (err) => (err ? reject(err) : resolve()));
  });
}

async function uploadAndWait(file) {
  console.log("Uploading video to Gemini...");
  let f = await ai.files.upload({ file, config: { mimeType: mimeOf(file) } });
  while (f.state === "PROCESSING") {
    process.stdout.write(".");
    await sleep(5000);
    f = await ai.files.get({ name: f.name });
  }
  console.log();
  if (f.state === "FAILED") throw new Error("Gemini file processing failed");
  return f;
}

async function detectMemes(uploaded) {
  const prompt = `
This is a Sinhala YouTube video where a creator reacts to memes.
Find EVERY separate meme the creator reacts to. For each one return the time range
that covers the meme being shown plus the creator's reaction to it, until they move on to the next meme.
Use MM:SS format (or HH:MM:SS if the video is over an hour). Segments must not overlap and must be in order.
Give a short English title for each (e.g. "guy falls off bike").`;

  const res = await ai.models.generateContent({
    model: MODEL,
    contents: createUserContent([createPartFromUri(uploaded.uri, uploaded.mimeType), prompt]),
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            start: { type: Type.STRING },
            end: { type: Type.STRING },
          },
          required: ["title", "start", "end"],
        },
      },
    },
  });
  return JSON.parse(res.text);
}

(async () => {
  const uploaded = await uploadAndWait(inputPath);
  const segments = await detectMemes(uploaded);
  console.log(`Found ${segments.length} meme segments`);

  const outDir = path.join(path.dirname(inputPath), "clips");
  fs.mkdirSync(outDir, { recursive: true });
  // timestamps save කරනවා - වැරදි තියෙනවනම් edit කරලා ආයෙ cut කරන්න පුළුවන්
  fs.writeFileSync(path.join(outDir, "segments.json"), JSON.stringify(segments, null, 2));

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const start = Math.max(0, toSeconds(s.start) - PAD_BEFORE);
    const end = toSeconds(s.end) + PAD_AFTER;
    if (end <= start) continue;
    const safe = s.title.replace(/[^a-z0-9]+/gi, "_").slice(0, 40);
    const out = path.join(outDir, `${String(i + 1).padStart(2, "0")}_${safe}.mp4`);
    console.log(`Cutting ${i + 1}/${segments.length}: ${s.start} -> ${s.end}`);
    await cutClip(inputPath, start, end, out);
  }

  await ai.files.delete({ name: uploaded.name }).catch(() => {});
  console.log("Done! Clips folder:", outDir);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
