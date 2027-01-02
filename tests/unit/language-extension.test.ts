import { describe, expect, it } from "vitest";

import {
  getLanguageExtension,
  getLanguageName,
  hasLanguageGrammar,
} from "@/features/editor/extensions/language-extension";

describe("getLanguageExtension", () => {
  it("should return an extension for JavaScript files", () => {
    const ext = getLanguageExtension("main.js");
    expect(ext).toBeDefined();
    expect(ext).not.toEqual([]);
  });

  it("should return an extension for TypeScript files", () => {
    const tsExt = getLanguageExtension("index.ts");
    const tsxExt = getLanguageExtension("App.tsx");
    expect(tsExt).toBeDefined();
    expect(tsxExt).toBeDefined();
  });

  it("should return an extension for JSX files", () => {
    const ext = getLanguageExtension("Component.jsx");
    expect(ext).toBeDefined();
  });

  it("should return an extension for HTML and CSS files", () => {
    const htmlExt = getLanguageExtension("index.html");
    const cssExt = getLanguageExtension("styles.css");
    expect(htmlExt).toBeDefined();
    expect(cssExt).toBeDefined();
  });

  it("should return an extension for JSON files", () => {
    const jsonExt = getLanguageExtension("config.json");
    expect(jsonExt).toBeDefined();
  });

  it("should return an extension for Markdown files (.md and .mdx)", () => {
    const mdExt = getLanguageExtension("README.md");
    const mdxExt = getLanguageExtension("docs.mdx");
    expect(mdExt).toBeDefined();
    expect(mdxExt).toBeDefined();
  });

  it("should return an extension for Python files", () => {
    const pyExt = getLanguageExtension("script.py");
    expect(pyExt).toBeDefined();
  });

  it("should return an extension for YAML files", () => {
    const yamlExt = getLanguageExtension("config.yaml");
    const ymlExt = getLanguageExtension("workflow.yml");
    expect(yamlExt).toBeDefined();
    expect(yamlExt).not.toEqual([]);
    expect(ymlExt).toBeDefined();
    expect(ymlExt).not.toEqual([]);
  });

  it("should handle mixed-case YAML extensions case-insensitively", () => {
    expect(getLanguageExtension("config.YAML")).not.toEqual([]);
    expect(getLanguageExtension("workflow.YmL")).not.toEqual([]);
  });

  it("should handle uppercase extensions case-insensitively", () => {
    const ext = getLanguageExtension("index.TS");
    expect(ext).toBeDefined();
    expect(ext).not.toEqual([]);
  });

  it("should return empty array for unsupported or unknown extensions", () => {
    expect(getLanguageExtension("Dockerfile")).toEqual([]);
    expect(getLanguageExtension("archive.tar.gz")).toEqual([]);
    expect(getLanguageExtension("plain-text")).toEqual([]);
  });
});

describe("getLanguageName", () => {
  it.each([
    ["app.js", "JavaScript"],
    ["component.jsx", "JavaScript"],
    ["index.ts", "TypeScript"],
    ["App.tsx", "TypeScript"],
    ["index.html", "HTML"],
    ["styles.css", "CSS"],
    ["config.json", "JSON"],
    ["README.md", "Markdown"],
    ["docs.mdx", "Markdown"],
    ["script.py", "Python"],
    ["config.yaml", "YAML"],
    ["workflow.yml", "YAML"],
  ])("resolves %s to %s", (filename, expected) => {
    expect(getLanguageName(filename)).toBe(expected);
  });

  it("uses Plain Text for unknown extensions and extensionless files", () => {
    expect(getLanguageName("notes.unknown")).toBe("Plain Text");
    expect(getLanguageName("Dockerfile")).toBe("Plain Text");
  });
});

describe("hasLanguageGrammar", () => {
  it.each(["config.yaml", "workflow.yml", "config.YAML", "workflow.YmL"])(
    "recognizes %s",
    (filename) => {
      expect(hasLanguageGrammar(filename)).toBe(true);
    },
  );

  it("returns false for unsupported extensions", () => {
    expect(hasLanguageGrammar("archive.tar.gz")).toBe(false);
    expect(hasLanguageGrammar("Dockerfile")).toBe(false);
  });
});
