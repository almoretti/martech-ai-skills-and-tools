// Where a container version comes from: the live version, one asked for by id, or an export file.
import { readFileSync } from "node:fs";
import { AxiError } from "axi-sdk-js";
import { BIN, isContainer, takeContainer, usage } from "./args.js";
import { indexContainer, normalise } from "./container.js";
import { request, requestAll } from "./http.js";

export const SOURCE_FLAGS = { version: "string", file: "string", json: "boolean" };

export async function containerPath(ctx, container) {
  if (!container.startsWith("GTM-")) return container;
  const found = await request(ctx, "accounts/containers:lookup", { tagId: container });
  if (!found.path) throw new AxiError(`Tag Manager API named no path for ${container}`, "BAD_RESPONSE");
  return found.path;
}

export function readExport(ctx, file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    // the parser's own message quotes the file
    throw usage(err instanceof SyntaxError ? `${file} is not valid JSON` : `cannot read ${file}: ${err.code ?? err.message}`);
  }
  const version = data?.containerVersion;
  if (version === null || typeof version !== "object" || ["tag", "trigger", "variable"].some((k) => version[k] !== undefined && !Array.isArray(version[k]))) {
    throw usage(`${file} is not a Tag Manager export`, ["In Tag Manager: Admin, Export Container; the file has a containerVersion"]);
  }
  const normal = normalise(version);
  ctx.redactor.learn(normal);
  return normal;
}

export async function readVersion(ctx, container, path, id) {
  try {
    const version = await request(ctx, id === undefined ? `${path}/versions:live` : `${path}/versions/${id}`);
    return { from: id === undefined ? "live version" : "version asked for; not necessarily live", ...indexContainer(normalise(version)) };
  } catch (err) {
    if (err.code !== "HTTP_404") throw err;
    throw new AxiError(id === undefined ? `no live version of ${container}: nothing is published yet, or the container does not exist` : `no version ${id} of ${container}`, "NOT_FOUND", [`Run \`${BIN} versions ${container}\` to list its versions`]);
  }
}

export const checkVersion = (id) => {
  if (id !== undefined && !/^\d+$/.test(id)) throw usage(`a version is a number, got \`${id}\``, [`Run \`${BIN} versions\` to list them`]);
};

// Takes the container off `positional` (unless --file stands in for it) and checks the flags; the function it returns
// does the reading, so a command can refuse wrong arguments before any request.
export function source(ctx, flags, positional) {
  if (flags.file !== undefined) {
    if (flags.version !== undefined) throw usage("--version reads from Google and --file from disk: use one");
    if (isContainer(positional[0])) throw usage("--file stands in for the container: leave the container out");
    return async () => ({ from: "export file", ...indexContainer(readExport(ctx, flags.file)) });
  }
  const container = takeContainer(ctx, positional);
  const { version: id } = flags;
  checkVersion(id);
  return async () => readVersion(ctx, container, await containerPath(ctx, container), id);
}

// The same for two versions, older first: [from] [to], or two exports. `to` is the live version when left out, `from`
// the version saved before it.
export function sourcePair(ctx, flags, positional) {
  const { file, "to-file": toFile } = flags;
  if (file !== undefined || toFile !== undefined) {
    if (file === undefined || toFile === undefined) throw usage("comparing exports takes two: --file <older.json> --to-file <newer.json>");
    if (isContainer(positional[0])) throw usage("--file stands in for the container: leave the container out");
    return async () => {
      const pair = [file, toFile].map((f) => ({ from: `export file ${f}`, ...indexContainer(readExport(ctx, f)) }));
      const [a, b] = pair.map((c) => c.version.containerId);
      if (a && b && a !== b) throw usage("the two files are exports of different containers: their ids say nothing about each other");
      return pair;
    };
  }
  const container = takeContainer(ctx, positional);
  const [older, newer] = positional.splice(0, 2);
  checkVersion(older);
  checkVersion(newer);
  return async () => {
    const path = await containerPath(ctx, container);
    const to = await readVersion(ctx, container, path, newer);
    if (older !== undefined) return [await readVersion(ctx, container, path, older), to];
    const live = Number(to.version.containerVersionId);
    const saved = (await requestAll(ctx, `${path}/version_headers`, "containerVersionHeader")).map((h) => Number(h.containerVersionId)).filter((id) => id < live);
    if (!saved.length) throw new AxiError(`no version was saved before the live one (${live})`, "NOT_FOUND", [`Run \`${BIN} versions ${container}\` and name two: \`${BIN} diff ${container} <from> <to>\``]);
    return [{ ...(await readVersion(ctx, container, path, String(Math.max(...saved)))), from: "saved just before the live version; possibly never published" }, to];
  };
}
