import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const testHome = mkdtempSync(join(tmpdir(), "pi-provider-kiro-test-"));

// Source modules resolve cache and credential paths from the home directory at
// import time. Keep tests independent from a developer's live Kiro state.
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.APPDATA = join(testHome, "AppData", "Roaming");
process.env.PATH = testHome;

// A scratch home does not isolate exported Kiro credentials or Pi settings.
// Tests for these overrides set them explicitly.
delete process.env.KIRO_PROFILE_ARN;
delete process.env.KIRO_API_KEY;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.KIRO_DEBUG;
delete process.env.KIRO_DEBUG_LOG;

// Each test file gets its own setup context and temporary home.
afterAll(() => {
  rmSync(testHome, { recursive: true, force: true });
});
