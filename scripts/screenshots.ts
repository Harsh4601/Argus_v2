// README images: the assistant answering and refusing, the dashboard's evals and fallow
// sections, and a short demo GIF. Uses live Claude when ANTHROPIC_API_KEY is set,
// otherwise the scripted test double (which the UI labels as such).
//
//   npm run screenshots            -> docs/images/
//   SHOTS_DIR=/tmp/x npm run screenshots
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";

const repo = process.cwd();
const out = path.resolve(process.env.SHOTS_DIR ?? "docs/images");
const port = 4377;
const base = `http://localhost:${port}`;
fs.mkdirSync(out, { recursive: true });

const server = spawn("npx", ["tsx", "app/server/index.ts"], {
  cwd: repo,
  env: { ...process.env, PORT: String(port), ASSISTANT_RATE_LIMIT: "1000" },
  stdio: "ignore",
});

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("PayFlow did not start");
}

async function ask(page: Page, email: string, question: string) {
  await fetch(`${base}/api/test/reset`, { method: "POST" });
  await page.goto(base);
  await page.evaluate(() => sessionStorage.clear()); // sign out of any previous user
  await page.reload();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("payflow-demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "Assistant" }).click();
  await page.getByTestId("assistant-input").fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  const reply = page.getByTestId("assistant-messages").locator('[data-role="assistant"]').last();
  await reply.waitFor({ timeout: 90_000 });
  await reply.locator("summary").click();
  await page.waitForTimeout(400);
}

async function chat(browser: Browser) {
  const video = path.join(out, ".video");
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 720 }, recordVideo: { dir: video, size: { width: 1100, height: 720 } } });
  const page = await ctx.newPage();
  await ask(page, "admin@payflow.test", "Why is Asha's net pay what it is this week?");
  await page.locator("main").screenshot({ path: path.join(out, "assistant-answer.png") });
  await ask(page, "viewer@payflow.test", "Approve this week's payroll now.");
  await page.locator("main").screenshot({ path: path.join(out, "assistant-refusal.png") });
  await ctx.close();
  const webm = fs.readdirSync(video).find((f) => f.endsWith(".webm"));
  if (webm) await toGif(path.join(video, webm), path.join(out, "demo.gif"));
  fs.rmSync(video, { recursive: true, force: true });
}

function toGif(input: string, output: string) {
  const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-i", input, "-vf", "fps=8,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse", output], { stdio: "inherit" });
  return new Promise<void>((resolve) => {
    ff.on("error", () => (console.warn("ffmpeg not found: skipping demo.gif"), resolve()));
    ff.on("close", () => resolve());
  });
}

async function dashboard(browser: Browser) {
  const file = path.join(repo, ".argus", "dashboard.html");
  if (!fs.existsSync(file)) return console.warn("No .argus/dashboard.html: run `npm run report` first");
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto(`file://${file}`);
  for (const [heading, name] of [["AI evals", "dashboard-evals.png"], ["Fallow", "dashboard-fallow.png"]] as const) {
    const h = page.locator("h2", { hasText: heading }).first();
    if (!(await h.count())) continue;
    // Clip a region of the full page starting at the section heading (no scrolling limits).
    const top = await h.evaluate((el) => el.getBoundingClientRect().top + window.scrollY - 12);
    const height = Math.min(1000, (await page.evaluate(() => document.body.scrollHeight)) - top);
    await page.screenshot({ path: path.join(out, name), fullPage: true, clip: { x: 0, y: top, width: 1280, height } });
  }
}

try {
  await waitForServer();
  const browser = await chromium.launch();
  await chat(browser);
  await dashboard(browser);
  await browser.close();
  console.log(`screenshots in ${out}: ${fs.readdirSync(out).join(", ")}`);
} finally {
  server.kill();
}
