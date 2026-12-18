// Reporting Service helpers: build a ReportRequest, unzip the single-file download, parse its CSV.
import { inflateRawSync } from "node:zlib";
import { AxiError } from "axi-sdk-js";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function toDate(d, flag) {
  const m = DATE.exec(d ?? "");
  if (!m) throw new AxiError(`--${flag} must be YYYY-MM-DD`, "VALIDATION_ERROR", [`got \`${d}\``]);
  return { Year: Number(m[1]), Month: Number(m[2]), Day: Number(m[3]) };
}

/** spec: { type, columns, aggregation?, accountId, time: {start,end} | {period}, scope? } */
export function buildReportRequest(spec) {
  const req = {
    Type: spec.type,
    ExcludeColumnHeaders: false,
    ExcludeReportFooter: true,
    ExcludeReportHeader: true,
    Format: "Csv",
    FormatVersion: "2.0",
    ReportName: spec.type.replace(/Request$/, ""),
    ReturnOnlyCompleteData: false,
    Columns: spec.columns,
    Scope: spec.scope ?? { AccountIds: [spec.accountId] },
  };
  if (spec.aggregation) req.Aggregation = spec.aggregation;
  if (spec.time) {
    req.Time = spec.time.period
      ? { PredefinedTime: spec.time.period }
      : { CustomDateRangeStart: toDate(spec.time.start, "start"), CustomDateRangeEnd: toDate(spec.time.end, "end") };
  }
  return { ReportRequest: req };
}

/** First file of a ZIP archive (report downloads are single-file ZIPs). */
export function unzipFirstEntry(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new AxiError("the report download is not a ZIP archive", "REPORT_ERROR");
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new AxiError("ZIP central directory not found", "REPORT_ERROR");
  const method = buf.readUInt16LE(cd + 10);
  const size = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  if (buf.readUInt32LE(local) !== 0x04034b50) throw new AxiError("ZIP local file header not found", "REPORT_ERROR");
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const data = buf.subarray(start, start + size);
  if (method === 0) return Buffer.from(data);
  if (method === 8) return inflateRawSync(data);
  throw new AxiError(`unsupported ZIP compression method ${method}`, "REPORT_ERROR");
}

/** CSV (quoted fields, embedded commas/newlines, doubled quotes) to objects keyed by the header row. */
export function csvToObjects(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  const [header, ...body] = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  return header ? body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]))) : [];
}
