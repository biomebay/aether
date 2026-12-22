#!/usr/bin/env bun
import { readdir } from "node:fs/promises";
import concurrently from "concurrently";

const [, , command] = process.argv;
if (!command) {
  console.error("usage: bun scripts/run.ts <package-script>");
  process.exit(2);
}

const mapPrefix = (prefix: string) => (folders: string[]) => folders.map((folder) => `${prefix}/${folder}`);

const folders = (
  await Promise.all([
    readdir("apps").then(mapPrefix("apps")),
    readdir("apps/workers").then(mapPrefix("apps/workers")),
    readdir("pkgs").then(mapPrefix("pkgs"))
  ])
).flat();

const paths = await Promise.all(
  folders.map(async (path) => {
    const file = Bun.file(`${path}/package.json`);
    if (!(await file.exists())) return;

    const packageJson = await file.json();
    if (packageJson.scripts && command in packageJson.scripts) return path;
  }),
).then((x) => x.filter((x) => x !== undefined));

const colors = ["blue", "green", "magenta", "yellow", "red"];

const { result } = concurrently(
  paths.map((path, index) => ({
    name: path,
    command: `cd ${path} && bun run ${command}`,
    prefixColor: colors[index % colors.length],
  })),
);

result.then((results) => {
  if (results.some(({ exitCode }) => exitCode !== 0)) process.exitCode = 1;
}).catch(() => {
  process.exitCode = 1;
});
