/// <reference types="node" />
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paseoHome, readDaemonConfig } from "./voices";

let cachedIconUri: string | null | undefined;

async function findPluginRoot(): Promise<string | null> {
  const candidates: string[] = [process.cwd()];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(here, path.resolve(here, ".."), path.resolve(here, "../.."));
  } catch {
    // Ignore when bundled without file URL.
  }

  const cfg = readDaemonConfig();
  const entry = cfg.plugins?.vocally;
  if (typeof entry?.path === "string") candidates.push(entry.path);
  if (typeof entry?.directory === "string") candidates.push(entry.directory);
  if (typeof entry?.source === "string" && path.isAbsolute(entry.source)) {
    candidates.push(entry.source);
  }

  const managedDir = path.join(paseoHome(), "plugins", "vocally");
  if (existsSync(managedDir)) {
    try {
      const subdirs = await readdir(managedDir, { withFileTypes: true });
      for (const sub of subdirs) {
        if (!sub.isDirectory()) continue;
        candidates.push(
          path.join(managedDir, sub.name, "checkout"),
          path.join(managedDir, sub.name, "node_modules", "vocally"),
          path.join(managedDir, sub.name),
        );
      }
    } catch {
      // Ignore unreadable managed dir.
    }
  }

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "paseo-plugin.json")) && existsSync(path.join(dir, "assets"))) {
      return dir;
    }
  }
  return null;
}

export async function getListingAssets(): Promise<{ iconUri: string | null }> {
  if (cachedIconUri !== undefined) return { iconUri: cachedIconUri };
  const root = await findPluginRoot();
  if (!root) {
    cachedIconUri = null;
    return { iconUri: null };
  }
  const iconPath = path.join(root, "assets", "icon.png");
  if (!existsSync(iconPath)) {
    cachedIconUri = null;
    return { iconUri: null };
  }
  const bytes = await readFile(iconPath);
  cachedIconUri = `data:image/png;base64,${bytes.toString("base64")}`;
  return { iconUri: cachedIconUri };
}
