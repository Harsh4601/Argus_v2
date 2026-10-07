# 5-minute Loom script (conversational)

**Before you hit record**
- Start the app (`npm run app`) and widen the browser window so the payroll table fits.
- Open these tabs: README (diagram), `argus/src/bench/scenarios.ts`, `argus/src/guardrails/policy.ts`, `argus/test/contract.ts`, `.argus/dashboard.html`, and one PR body from `.argus/runs/…/c1-pr.md`.
- Terminal ready, font size bumped up.
- Lines in *[brackets]* are what to do on screen. Don't read the script word for word. Glance at it, then say it your way. The fillers are there to keep you loose, not to memorise.

---

### 0:00 – 0:30 · Hook (camera on, no screen yet)

"Hey! So, um, I'm Harsh, and in this video I want to walk you through Argus. It's an autonomous QA system I built for this role.

So basically, the problem is this: you know when your E2E suite goes red in CI? Someone has to sit there and figure out, okay, is this an actual bug? Did someone just rename a button? Is it a flaky test? Or is the environment broken? And that's, honestly, pretty repetitive work. But it's also exactly where you have to be really careful with AI, especially when it's payroll and money. So that's what I built Argus to handle."

### 0:30 – 1:15 · Architecture

*[Share screen, open the README diagram]*

"Okay, so here's the big picture. I built a small payroll app called PayFlow as the target. It's React and Express, and it has twelve Playwright tests.

When tests fail, the first thing Argus does is actually… not call the LLM at all. It re-runs the failures, and if a test passes sometimes and fails sometimes on the same commit, well, that's flaky by definition, right? No model needed. Same thing if the app doesn't even boot: that's an environment problem.

Only the failures that rules can't explain go to Claude, for triage. And it looks at all of them together, so if three tests fail because of one renamed button, that's one problem, not three bug reports.

Then, depending on the answer, it either goes to a healer, which fixes outdated tests, or to a repro agent plus a fixer for real bugs. And the key thing here is that every single patch gets verified in a separate git worktree. If the tests don't actually go green, it doesn't count. Model confidence doesn't count."

### 1:15 – 2:45 · Live demo

*[Switch to terminal and run:]*
```bash
npm run bench -- --only bug-overtime-all-hours,drift-run-payroll-renamed
```

"So let me just show you this live. I'm running two scenarios from my benchmark.

*[While it runs, open `scenarios.ts`]*

This first one, look at the commit message: 'refactor: simplify overtime calculation'. Sounds totally harmless, right? But it actually pays all hours at 1.5x instead of just the hours over forty. Which is, you know, exactly how real regressions sneak in.

*[Back to terminal, point at the output]*

Okay, so you can see triage grouped three failing tests into one root cause and called it a product bug. Then the repro agent wrote a small test, and this part I really like: Argus checks that the test fails three out of three times on the buggy code, and that it passes on the previous commit. So we know it's actually isolating this regression.

*[Open the PR body, `c1-pr.md`]*

And this is the PR it prepares. There's the evidence, the bug report, the repro test, the fix… and down here, since it touched the payroll math file, the policy says it needs two human approvals and it's labelled do-not-auto-merge. So the AI can propose the fix, but it can't ship it on its own.

The second scenario is just a button rename, and the healer updated the test to use a role-based locator. That's low risk, so it's actually eligible for auto-merge."

### 2:45 – 3:45 · Guardrails

*[Open `policy.ts`, scroll to `expected-values-frozen`]*

"Now, honestly, this is the part I think matters most.

So imagine triage gets it wrong and calls a real bug test drift. What's the easiest way for an agent to make that test pass? Just… change the expected value, right? Edit forty-one fifty to whatever the buggy app returns. And boom, green build, hidden bug.

So the healer literally can't do that. It can't change expected values, can't delete assertions, can't add skips or timeouts. And the fixer, on the other side, can't touch tests at all, and can't add hacks like 'if we're in CI, do this'.

*[Open `contract.ts`, show the adversarial case]*

And I actually test this. There's a contract test with a deliberately bad scripted model that tries to do exactly that, edit the expected amount, and the guardrails block it every time."

### 3:45 – 4:30 · Results and what I learned

*[Open `dashboard.html`]*

"Okay, results. I ran the full benchmark three times with Claude Sonnet.

The first run got eleven out of twelve. And the one it missed was actually kind of interesting: a flaky test happened to fail five out of five times just by chance, so triage thought it was a real bug. So I added escalated probing when the code change introduces randomness or timers.

Then, um, funny thing: on the second run, Argus started flagging flakes in my own test setup. Turned out the database-reset request was getting dropped about once every fifty runs. I proved it never even reached the server, fixed it with a retry, and after that it was 384 out of 384 green.

So on the final run: all eleven scenarios that occurred were resolved. Six out of six bugs fixed, three out of three tests healed, zero false bug reports, and the whole run cost about thirty-seven cents."

### 4:30 – 5:00 · Wrap-up (camera on)

"I'll be upfront about the limits too. Flake detection is still probabilistic. The final numbers are in-sample, since I tuned on the same scenarios, so the next step would be a held-out set from real regressions. And for big suites you'd want test-impact analysis instead of rerunning everything.

But yeah, that's basically how I'd approach building the QA engine for you: rules first, verify everything, and let the AI earn autonomy based on risk. Thanks so much for watching. I'd love to chat more!"

---

**Tips**
- Aim for about 4:45 so you have room to breathe.
- If the live bench is slow, record that part separately and cut it in, or show a finished run's output.
- Pause after big lines like "hidden bug" and "thirty-seven cents". Pauses sound confident.
- Do one practice take without recording. The second take is usually the natural one.
