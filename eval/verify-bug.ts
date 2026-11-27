/**
 * Step A of the end-to-end experiment: proves the seeded bug is real.
 *
 *   1. copies demo/spring-app twice into a temp dir (it is never modified in place)
 *   2. applies baseline.patch to one copy  → the working baseline
 *   3. runs `./mvnw test` in both copies
 *   4. asserts: baseline passes; buggy version compiles, starts, and fails exactly the
 *      small-payment test with a DataIntegrityViolationException from chk_payment_status
 *   5. writes the real, captured stack trace to captured/ (the investigation input)
 *
 * Usage: npm run test:spring   (needs Java 21: on PATH or via JAVA_HOME)
 */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PROJECT_ROOT } from "../src/config";

const APP_DIR = path.join(PROJECT_ROOT, "demo", "spring-app");
export const FIXTURE_DIR = path.join(PROJECT_ROOT, "eval", "fixtures", "payment-status-constraint");
const CAPTURED_DIR = path.join(FIXTURE_DIR, "captured");
const FAILING_TEST = "createsPaymentAndReadsItBack";

interface TestCaseResult {
  name: string;
  problem: { kind: "error" | "failure"; type: string; message: string; stackTrace: string } | null;
}

interface MavenRun {
  exitCode: number;
  tests: TestCaseResult[];
  log: string;
}

async function runMaven(dir: string): Promise<MavenRun> {
  const env = { ...process.env };
  if (env.JAVA_HOME) env.PATH = `${path.join(env.JAVA_HOME, "bin")}${path.delimiter}${env.PATH}`;
  const log: string[] = [];
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn("./mvnw", ["-B", "-ntp", "test"], { cwd: dir, env });
    child.stdout.on("data", (d) => log.push(String(d)));
    child.stderr.on("data", (d) => log.push(String(d)));
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
  return { exitCode, tests: await readSurefireReports(path.join(dir, "target", "surefire-reports")), log: log.join("") };
}

const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const attr = (attrs: string, name: string) => decode(new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "");

/** Minimal parser for surefire's TEST-*.xml (fixed, machine-generated format). */
export function parseSurefireXml(xml: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];
  for (const m of xml.matchAll(/<testcase\s([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const body = m[2] ?? "";
    const p = /<(error|failure)\s([^>]*)>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/\1>/.exec(body);
    results.push({
      name: attr(m[1]!, "name"),
      problem: p
        ? { kind: p[1] as "error" | "failure", type: attr(p[2]!, "type"), message: attr(p[2]!, "message"), stackTrace: p[3]!.trim() }
        : null,
    });
  }
  return results;
}

async function readSurefireReports(dir: string): Promise<TestCaseResult[]> {
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.startsWith("TEST-") && f.endsWith(".xml"));
  const all: TestCaseResult[] = [];
  for (const f of files) all.push(...parseSurefireXml(await readFile(path.join(dir, f), "utf8")));
  return all;
}

function check(label: string, ok: boolean, detail = ""): boolean {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

async function main(): Promise<number> {
  const work = await mkdtemp(path.join(os.tmpdir(), "tracepilot-verify-"));
  const buggyDir = path.join(work, "buggy");
  const baselineDir = path.join(work, "baseline");
  const copy = (dest: string) => cp(APP_DIR, dest, { recursive: true, filter: (src) => !src.includes(`${path.sep}target`) });
  await copy(buggyDir);
  await copy(baselineDir);
  await promisify(execFile)("git", ["apply", path.join(FIXTURE_DIR, "baseline.patch")], { cwd: baselineDir });

  console.log("[Verify] Running baseline (demo app + baseline.patch) ...");
  const baseline = await runMaven(baselineDir);
  console.log("[Verify] Running buggy version (demo app as shipped) ...");
  const buggy = await runMaven(buggyDir);

  const failed = (r: MavenRun) => r.tests.filter((t) => t.problem);
  const buggyFailure = buggy.tests.find((t) => t.name === FAILING_TEST)?.problem ?? null;

  console.log("\n[Verify] Results");
  const results = [
    check("baseline build succeeds", baseline.exitCode === 0, `exit ${baseline.exitCode}`),
    check("baseline: all tests pass", baseline.tests.length >= 4 && failed(baseline).length === 0, `${baseline.tests.length} tests, ${failed(baseline).length} failing`),
    check("buggy: compiles and runs its tests (application context starts)", buggy.tests.length === baseline.tests.length, `${buggy.tests.length} tests ran`),
    check("buggy: build fails", buggy.exitCode !== 0, `exit ${buggy.exitCode}`),
    check(`buggy: exactly one failing test (${FAILING_TEST})`, failed(buggy).length === 1 && buggyFailure !== null, failed(buggy).map((t) => t.name).join(", ")),
    check(
      "buggy: fails for the intended reason (DataIntegrityViolationException on CHK_PAYMENT_STATUS)",
      !!buggyFailure &&
        buggyFailure.stackTrace.includes("org.springframework.dao.DataIntegrityViolationException") &&
        buggyFailure.stackTrace.includes('Check constraint violation: "CHK_PAYMENT_STATUS'),
    ),
    check("buggy: large payments (PENDING) still succeed", buggy.tests.some((t) => t.name === "createsLargePayment" && !t.problem)),
  ];

  const ok = results.every(Boolean);
  if (buggyFailure) {
    await mkdir(CAPTURED_DIR, { recursive: true });
    await writeFile(path.join(CAPTURED_DIR, "stack-trace.txt"), buggyFailure.stackTrace + "\n");
    // The investigation input: a one-line symptom plus the verbatim captured stack trace. No hint of the location.
    await writeFile(
      path.join(CAPTURED_DIR, "error-report.txt"),
      "Creating a payment fails: POST /api/payments returns an error instead of 201 Created.\n\n" +
        "Stack trace:\n" +
        buggyFailure.stackTrace +
        "\n",
    );
    await writeFile(
      path.join(CAPTURED_DIR, "verification.json"),
      JSON.stringify(
        {
          verifiedAt: new Date().toISOString(),
          passed: ok,
          baseline: { exitCode: baseline.exitCode, tests: baseline.tests.map((t) => ({ name: t.name, passed: !t.problem })) },
          buggy: { exitCode: buggy.exitCode, tests: buggy.tests.map((t) => ({ name: t.name, passed: !t.problem, type: t.problem?.type })) },
        },
        null,
        2,
      ) + "\n",
    );
    console.log(`\n[Verify] Captured stack trace → ${path.relative(PROJECT_ROOT, CAPTURED_DIR)}/`);
  }
  if (!ok) {
    console.log(`\n[Verify] Maven logs kept in ${work}`);
    return 1;
  }
  await rm(work, { recursive: true, force: true });
  console.log("\n[Verify] Bug reproduced: baseline passes, buggy version fails for the intended reason.");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err);
    process.exit(1);
  });
}
