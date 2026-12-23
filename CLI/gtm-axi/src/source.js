// Where a container version comes from: the live version, one asked for by id, or an export file.
import { readFileSync } from "node:fs";
import { AxiError } from "axi-sdk-js";
import { BIN, isContainer, takeContainer, usage } from "./args.js";
import { indexContainer, normalise } from "./container.js";
import { request } from "./http.js";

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
  if (id !== undefined && !/^\d+$/.test(id)) throw usage(`--version takes a version number, got \`${id}\``, [`Run \`${BIN} versions\` to list them`]);
  return async () => {
    const path = await containerPath(ctx, container);
    try {
      const version = await request(ctx, id === undefined ? `${path}/versions:live` : `${path}/versions/${id}`);
      return { from: id === undefined ? "live version" : "version asked for; not necessarily live", ...indexContainer(normalise(version)) };
    } catch (err) {
      if (err.code !== "HTTP_404") throw err;
      throw new AxiError(id === undefined ? `no live version of ${container}: nothing is published yet, or the container does not exist` : `no version ${id} of ${container}`, "NOT_FOUND", [`Run \`${BIN} versions ${container}\` to list its versions`]);
    }
  };
}
