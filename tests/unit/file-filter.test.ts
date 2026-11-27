import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isIncludedPath } from "../../src/ingestion/file-filter";
import { fingerprint, listRepoFiles } from "../../src/ingestion/walker";
import { makeTempRepo } from "../helpers/temp-repo";

describe("isIncludedPath", () => {
  it.each([
    "src/main/java/com/example/App.java",
    "README.md",
    "src/main/resources/application.yml",
    "src/main/resources/application-test.yaml",
    "src/main/resources/application.properties",
    "src/main/resources/db/migration/V1__init.sql",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle.kts",
    "src/main/java/com/example/auth/Credentials.java", // code, not a secret store
  ])("includes %s", (p) => expect(isIncludedPath(p)).toBe(true));

  it.each([
    ".env",
    ".env.production",
    "config/.env",
    ".git/config",
    ".git/HEAD",
    "node_modules/lib/index.md",
    "target/classes/application.yml",
    "build/generated/Foo.java",
    "app/build/tmp/x.java",
    "src/main/generated/Gen.java",
    ".idea/workspace.yml",
    ".mvn/wrapper/maven-wrapper.properties",
    "src/main/resources/secrets.yml",
    "config/credentials.properties",
    "keys/private-key.properties",
    "logo.png",
    "lib/app.jar",
    "src/main/kotlin/App.kts",
    "Main.class",
  ])("excludes %s", (p) => expect(isIncludedPath(p)).toBe(false));
});

describe("listRepoFiles", () => {
  it("walks the tree, applies the filter, skips binaries, and sorts by path", async () => {
    const root = await makeTempRepo({
      "src/main/java/B.java": "class B {}\n",
      "src/main/java/A.java": "class A {}\n",
      "README.md": "# Demo\n",
      ".env": "SECRET=1\n",
      "target/classes/A.java": "class A {}\n",
      "src/main/resources/data.sql": Buffer.from([0x49, 0x00, 0x4e]), // NUL byte → binary
    });
    const files = await listRepoFiles(root);
    expect(files.map((f) => f.relPath)).toEqual(["README.md", "src/main/java/A.java", "src/main/java/B.java"]);
  });

  it("does not follow symlinks out of the repository", async () => {
    const outside = await makeTempRepo({ "Leak.java": "class Leak {}\n" });
    const root = await makeTempRepo({ "App.java": "class App {}\n" });
    await symlink(outside, path.join(root, "linked"));
    await symlink(path.join(outside, "Leak.java"), path.join(root, "Leak.java"));
    const files = await listRepoFiles(root);
    expect(files.map((f) => f.relPath)).toEqual(["App.java"]);
  });

  it("fingerprint changes when content changes and is stable otherwise", async () => {
    const a = await listRepoFiles(await makeTempRepo({ "A.java": "class A {}\n" }));
    const a2 = await listRepoFiles(await makeTempRepo({ "A.java": "class A {}\n" }));
    const b = await listRepoFiles(await makeTempRepo({ "A.java": "class A { int x; }\n" }));
    const renamed = await listRepoFiles(await makeTempRepo({ "B.java": "class A {}\n" }));
    expect(fingerprint(a)).toBe(fingerprint(a2));
    expect(fingerprint(a)).not.toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(fingerprint(renamed));
  });
});
