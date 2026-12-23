// microsoft-ads-axi: a read-only AXI for the Microsoft Advertising (Bing Ads) REST API v13.
// Shape: microsoft-ads-axi <command> [account-id] [ids…] [--flag value]…   Reports: microsoft-ads-axi report <type> …
import { readFileSync } from "node:fs";
import { AxiError, runAxiCli } from "axi-sdk-js";
import { describe, isGoogle, loadCredentials, locate, login, LOGIN_HINT } from "./auth.js";
import { buildReportRequest, csvToObjects, unzipFirstEntry } from "./report.js";
import { VERSION } from "./version.js";

const REPORTS = JSON.parse(readFileSync(new URL("./reports.json", import.meta.url), "utf8"));
const BIN = "microsoft-ads-axi";
const DEFAULT_LIMIT = 50;
const TRUNCATE = 300;
const BASE = {
  campaign: "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13",
  customer: "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13",
  reporting: "https://reporting.api.bingads.microsoft.com/Reporting/v13",
  adInsight: "https://adinsight.api.bingads.microsoft.com/AdInsight/v13",
  bulk: "https://bulk.api.bingads.microsoft.com/Bulk/v13",
};

// Enum values from the Campaign Management v13 WSDL.
const CAMPAIGN_TYPES = "Search,Shopping,Audience,DynamicSearchAds,PerformanceMax"; // the original's default set
const CAMPAIGN_STATUS = ["Active", "Paused", "BudgetPaused", "BudgetAndManualPaused", "Suspended"];
const CAMPAIGN_FIELDS = "AdScheduleUseSearcherTimeZone,BidStrategyId,CpvCpmBiddingScheme,DynamicFeedSetting,MaxConversionValueBiddingScheme,MultimediaAdsBidAdjustment,TargetImpressionShareBiddingScheme,TargetSetting,VerifiedTrackingSetting";
const ADGROUP_FIELDS = "AdScheduleUseSearcherTimeZone,CpmBid,CpvBid,MultimediaAdsBidAdjustment";
const AD_TYPES = ["AppInstall", "DynamicSearch", "ExpandedText", "Hotel", "Product", "ResponsiveAd", "ResponsiveSearch"];
const AUDIENCE_TYPES = "Custom,InMarket,Product,RemarketingList,SimilarRemarketingList,CombinedList,CustomerList,ImpressionBasedRemarketingList";
const EXTENSION_TYPES = "ActionAdExtension,AppAdExtension,CallAdExtension,CalloutAdExtension,DisclaimerAdExtension,FilterLinkAdExtension,FlyerAdExtension,ImageAdExtension,LocationAdExtension,LogoAdExtension,PriceAdExtension,PromotionAdExtension,ReviewAdExtension,SitelinkAdExtension,StructuredSnippetAdExtension,VideoAdExtension";
const GOAL_TYPES = "Url,Duration,PagesViewedPerVisit,Event,AppInstall,OfflineConversion"; // InStoreTransaction empties the whole REST result
const CAMPAIGN_CRITERIA = ["Location", "Radius", "LocationIntent", "Age", "Gender", "DayTime", "Device", "Webpage", "ProductScope", "Audience", "CustomAudience", "InMarketAudience", "RemarketingList", "SimilarRemarketingList", "CombinedList", "CustomerList", "ProductAudience", "ImpressionBasedRemarketingList", "CompanyName", "JobFunction", "Industry", "JobSeniority", "JobTitle", "Store"];
const ADGROUP_CRITERIA = ["Location", "Radius", "LocationIntent", "Age", "Gender", "DayTime", "Device", "Webpage", "ProductPartition", "CustomAudience", "InMarketAudience", "RemarketingList", "SimilarRemarketingList", "CombinedList", "CustomerList", "ProductAudience", "ImpressionBasedRemarketingList", "CompanyName", "JobFunction", "Industry", "JobSeniority", "Genre", "Placement", "Topic", "HotelGroup"];
const NETWORKS = ["OwnedAndOperatedAndSyndicatedSearch", "OwnedAndOperatedOnly", "SyndicatedSearchOnly"];

// ---- small helpers -------------------------------------------------------------------------------------------------

const usageError = (msg, help = []) => new AxiError(msg, "VALIDATION_ERROR", help);
const normalizeId = (id) => String(id).replace(/-/g, "");
const list = (v) => String(v).split(",").map((s) => s.trim()).filter(Boolean);
const isId = (v) => /^\d[\d-]*$/.test(v ?? "");
const get = (o, path) => path.split(".").reduce((cur, k) => (cur == null ? undefined : cur[k]), o);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function truncate(value, full) {
  if (full) return value;
  if (typeof value === "string" && value.length > TRUNCATE) return `${value.slice(0, TRUNCATE)}… (truncated, ${value.length} chars total)`;
  if (Array.isArray(value)) return value.map((v) => truncate(v, full));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v, full)]));
  return value;
}

/** Drop nulls, empty arrays and empty objects, so a detail view shows only what is set. */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact).filter((v) => v !== undefined);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const c = compact(v);
      if (c === null || c === undefined || (Array.isArray(c) && !c.length) || (typeof c === "object" && !Array.isArray(c) && !Object.keys(c).length)) continue;
      out[k] = c;
    }
    return out;
  }
  return value;
}

function pick(item, fields) {
  if (fields === "all") return compact(item);
  const row = {};
  for (const f of list(fields)) {
    let v = get(item, f);
    if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) v = v.join(" | ");
    row[f] = v === undefined ? null : v;
  }
  return row;
}

// ---- HTTP ----------------------------------------------------------------------------------------------------------

/** Every Microsoft error object (ApiFault, AdApiFaultDetail, OperationErrors, BatchErrors, PartialErrors) in a body. */
function errorsIn(data, keys = ["Errors", "OperationErrors", "BatchErrors", "PartialErrors", "Detail", "Details"]) {
  const out = [];
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    if (typeof o.Message === "string" && o.Message) out.push({ code: o.ErrorCode ?? o.Code ?? "", message: o.Message, ...(o.Index != null ? { index: o.Index } : {}) });
    for (const k of keys) if (o[k]) walk(o[k]);
  };
  walk(data);
  return out;
}

function apiError(errs, status, service, path) {
  const text = errs.length ? errs.map((e) => `${e.code ? `${e.code}: ` : ""}${e.message}`).join("; ") : `HTTP ${status}`;
  const codes = errs.map((e) => String(e.code)).join(" ");
  const help = [];
  let code = status ? `HTTP_${status}` : "API_ERROR";
  if (status === 401 || /AuthenticationTokenExpired|InvalidCredentials|ExpiredCredentials|\b10[59]\b/.test(codes)) {
    code = "AUTH_EXPIRED";
    help.push(LOGIN_HINT);
  } else if (/GoogleAccountIsRequired|\b126\b/.test(codes)) {
    code = "AUTH_REQUIRED";
    help.push(`This user signs in with Google: run \`${BIN} auth login --identity-provider google --client-id <google-client-id> --client-secret <secret> --developer-token <token>\``);
  } else if (/DeveloperToken/i.test(codes)) help.push("The developer token was rejected: check developer_token in the credentials (https://developers.ads.microsoft.com/Account)");
  else if (/UserIsNotAuthorized|\b106\b/.test(codes)) help.push(`The signed-in user cannot access this account or customer: run \`${BIN} accounts\` for the IDs it can use`);
  else if (/CustomerId|CustomerAccountId|AccountId/i.test(codes + text)) help.push(`Check the account ID (\`${BIN} accounts\`) or pass --customer-id via \`auth login --customer-id <id>\``);
  else if (status === 400) help.push(`Run \`${BIN} <command> --help\` for valid flags and values`);
  if (status === 429 || /CallRateExceeded/i.test(codes)) help.push("Rate limited: wait a minute and retry");
  return new AxiError(`Microsoft Advertising ${service} ${path}: ${text}`, code, help);
}

function client(creds, { fetchImpl, env }) {
  return async (service, path, body = {}, { accountId, customerId } = {}) => {
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.access_token}`,
      DeveloperToken: creds.developer_token,
    };
    if (isGoogle(creds)) headers.IdentityProvider = "Google"; // else error 126 GoogleAccountIsRequired
    const acc = accountId || creds.account_id || env.MICROSOFT_ADS_ACCOUNT_ID;
    const cust = customerId || creds.customer_id || env.MICROSOFT_ADS_CUSTOMER_ID;
    if (acc) headers.CustomerAccountId = String(acc);
    if (cust) headers.CustomerId = String(cust);
    let res;
    try {
      res = await fetchImpl(`${BASE[service]}/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    } catch (err) {
      throw new AxiError(`could not reach Microsoft Advertising: ${err.message}`, "NETWORK_ERROR", ["Check the connection and retry"]);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 500) };
    }
    if (!res.ok) throw apiError(errorsIn(data), res.status, service, path);
    // A 200 can still carry a failed operation (OperationErrors) or failed items (PartialErrors / BatchErrors).
    const opErrs = errorsIn(data, ["OperationErrors"]);
    if (opErrs.length) throw apiError(opErrs, 0, service, path);
    const partial = errorsIn(data, ["PartialErrors", "BatchErrors"]);
    if (partial.length) Object.defineProperty(data, "__partial", { value: partial });
    return data;
  };
}

// ---- argument parsing ----------------------------------------------------------------------------------------------

const COMMON = {
  fields: { desc: "Comma-separated fields to show (dotted paths ok), or `all`" },
  limit: { desc: "Rows to show", def: DEFAULT_LIMIT },
  full: { desc: "Show long text untruncated", bool: true },
  credentials: { desc: "Credentials file (default ~/.config/microsoft-ads-cli/credentials.json; env MICROSOFT_ADS_CREDENTIALS)" },
};

function parse(name, spec, args) {
  const valid = { ...spec.flags, ...(spec.noCommon ? { credentials: COMMON.credentials } : COMMON) };
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    let [k, v] = a.slice(2).split(/=(.*)/s, 2);
    const f = valid[k];
    if (!f) {
      throw usageError(`unknown flag --${k} for \`${name}\``, [
        `valid flags: ${Object.keys(valid).map((x) => `--${x}`).join(", ")}`,
        `Run \`${BIN} ${name} --help\``,
      ]);
    }
    if (f.bool) v = v ?? "true";
    else if (v === undefined) v = args[++i];
    if (v === undefined || (!f.bool && v.startsWith("--"))) throw usageError(`--${k} needs a value`, [`Run \`${BIN} ${name} --help\``]);
    if (f.enum) for (const x of f.multi ? list(v) : [v]) if (!f.enum.includes(x)) throw usageError(`--${k} must be ${f.multi ? "a comma list of" : "one of"}: ${f.enum.join(", ")}`, [`got \`${x}\``]);
    flags[k] = f.bool ? v !== "false" : v;
  }
  for (const [k, f] of Object.entries(valid)) if (flags[k] === undefined && f.def !== undefined) flags[k] = f.def;
  for (const [k, f] of Object.entries(spec.flags ?? {})) if (f.required && flags[k] === undefined) throw usageError(`--${k} is required for \`${name}\``, [`Usage: ${usage(name, spec)}`]);
  return { flags, pos };
}

/** Split positionals into the (optional) leading account ID and the command's own arguments (no network). */
function splitPos(name, spec, pos) {
  pos = [...pos];
  const need = spec.pos ?? [];
  const optional = need.filter((p) => p.startsWith("[")).length;
  const variadic = need.at(-1)?.endsWith("...");
  let account;
  if (spec.account && (variadic ? pos.length > 1 && isId(pos[0]) : pos.length === need.length + 1)) account = pos.shift();
  if (variadic ? pos.length < 1 : pos.length > need.length || pos.length < need.length - optional) {
    throw usageError(pos.length > need.length ? `unexpected argument: ${pos.slice(need.length).join(" ")}` : `missing <${need[pos.length].replace(/\.\.\.$/, "")}>`, [`Usage: ${usage(name, spec)}`]);
  }
  return { account, pos };
}

/** The account ID given, else the saved default. */
function accountOf(name, spec, given, creds, env) {
  const account = given ?? creds?.account_id ?? env.MICROSOFT_ADS_ACCOUNT_ID;
  if (!account) throw usageError(`\`${name}\` needs an ad account ID`, [`Usage: ${usage(name, spec)}`, `Run \`${BIN} accounts\` to list account IDs, or save a default with \`auth login --account-id <id>\``]);
  return normalizeId(account);
}

function usage(name, spec) {
  return [BIN, name, spec.account ? "[account-id]" : "", ...(spec.pos ?? []).map((p) => (p.startsWith("[") ? p : `<${p}>`))].filter(Boolean).join(" ");
}

function commandHelp(name, spec) {
  const flags = {};
  for (const [k, f] of Object.entries({ ...spec.flags, ...(spec.noCommon ? { credentials: COMMON.credentials } : COMMON) })) {
    flags[`--${k}`] = [f.desc, f.required ? "required" : "", f.def !== undefined ? `default ${f.def}` : "", f.enum ? `one of ${f.enum.join("|")}` : ""].filter(Boolean).join("; ");
  }
  const out = { command: name, description: spec.summary, usage: `${usage(name, spec)} [--flag value]…` };
  if (spec.api) out.api = spec.api;
  if (spec.fields) out.default_fields = spec.fields;
  out.flags = flags;
  if (spec.account) out.account = "the first argument, or the saved default (auth login --account-id) / MICROSOFT_ADS_ACCOUNT_ID";
  out.examples = spec.examples;
  return out;
}

// ---- output shaping ------------------------------------------------------------------------------------------------

function firstArrayKey(data) {
  return Object.keys(data).find((k) => Array.isArray(data[k]) && !/Errors$/.test(k));
}

function shapeList(items, { flags, label, fields, subject, argv, partial }) {
  items = items.filter((x) => x != null);
  if (!items.length && partial?.length) throw new AxiError(partial.map((e) => `${e.code}: ${e.message}`).join("; "), "API_ERROR", ["Check the IDs and types you passed"]);
  const out = {};
  const help = [];
  if (!items.length) out[label] = `0 ${label}${subject ? ` ${subject}` : ""}`;
  else {
    const limit = Math.max(1, Number(flags.limit) || DEFAULT_LIMIT);
    const shown = items.slice(0, limit);
    out.count = shown.length < items.length ? `${shown.length} of ${items.length} total` : items.length;
    out[label] = truncate(shown.map((x) => pick(x, flags.fields || fields)), flags.full);
    if (shown.length < items.length) help.push(`Run \`${BIN} ${argv.join(" ")} --limit ${items.length}\` to see all`);
    if (!flags.fields) help.push(`Add \`--fields all\` (or --fields a,b.c) for more fields`);
  }
  if (partial?.length) out.partial_errors = partial;
  return { out, help };
}

function shapeDetail(obj, flags) {
  return truncate(flags.fields ? pick(obj, flags.fields) : compact(obj), flags.full);
}

// ---- commands ------------------------------------------------------------------------------------------------------
// Each: summary, account (takes an ad account ID), pos (its own positionals), flags, fields (default list fields),
// api (operation), examples, run({api, account, pos, flags, creds}) → { items | detail, label, subject, extra, help }.

const ID = "<id>";
const C = {
  user: {
    summary: "The signed-in user and their customer roles (a credentials check)",
    api: "customer User/Query",
    examples: [`${BIN} user`],
    async run({ api }) {
      const d = await api("customer", "User/Query", { UserId: null });
      return { detail: { ...d.User, CustomerRoles: d.CustomerRoles }, help: [`Run \`${BIN} accounts\` for the ad accounts this user can reach`] };
    },
  },
  accounts: {
    summary: "Ad accounts the signed-in user can access (Active and Pause unless --all-statuses)",
    api: "customer User/Query + Accounts/Search",
    fields: "Id,Name,Number,AccountLifeCycleStatus,CurrencyCode",
    flags: { "all-statuses": { desc: "Include Draft, Inactive and Pending accounts", bool: true }, page: { desc: "Result page (1,000 accounts per page)", def: 0 } },
    examples: [`${BIN} accounts`, `${BIN} accounts --all-statuses --fields Id,Name,ParentCustomerId`],
    async run({ api, flags }) {
      const items = await listAccounts(api, Number(flags.page), flags["all-statuses"]);
      const help = [`Run \`${BIN} campaigns <account-id>\` to list an account's campaigns`];
      if (items.pageFull) help.push(`Run \`${BIN} accounts --page ${Number(flags.page) + 1}\` for the next 1,000`);
      return { items, label: "accounts", subject: "for this user", help };
    },
  },
  account: {
    summary: "One ad account's details",
    account: true,
    api: "customer Account/Query",
    examples: [`${BIN} account 987654321`],
    async run({ api, account }) {
      const d = await api("customer", "Account/Query", { AccountId: account });
      return { detail: d.Account, help: [`Run \`${BIN} campaigns ${account}\``] };
    },
  },
  "account-hierarchy": {
    summary: "Ad accounts under a manager account (customer); default customer from the credentials",
    pos: ["[customer-id]"],
    api: "customer AccountsInfo/Query",
    fields: "Id,Name,Number,AccountLifeCycleStatus",
    flags: { "only-parent-accounts": { desc: "Exclude accounts linked from other customers", bool: true } },
    examples: [`${BIN} account-hierarchy`, `${BIN} account-hierarchy 123456789 --only-parent-accounts`],
    async run({ api, pos, flags, creds, env }) {
      const id = pos[0] ? normalizeId(pos[0]) : (creds.customer_id ?? env.MICROSOFT_ADS_CUSTOMER_ID ?? null);
      const d = await api("customer", "AccountsInfo/Query", { CustomerId: id, OnlyParentAccounts: !!flags["only-parent-accounts"] }, { customerId: id ?? undefined });
      return { items: d.AccountsInfo ?? [], label: "accounts", subject: id ? `under customer ${id}` : "for this user" };
    },
  },
  customers: {
    summary: "Manager accounts (customers) the user can access",
    api: "customer CustomersInfo/Query",
    fields: "Id,Name",
    flags: { name: { desc: "Only names starting with this (case-insensitive)", def: "" }, top: { desc: "Maximum customers to fetch", def: 100 } },
    examples: [`${BIN} customers`, `${BIN} customers --name acme`],
    async run({ api, flags }) {
      const d = await api("customer", "CustomersInfo/Query", { CustomerNameFilter: flags.name, TopN: Number(flags.top) });
      return { items: d.CustomersInfo ?? [], label: "customers", subject: flags.name ? `named ${flags.name}*` : "", help: [`Run \`${BIN} account-hierarchy <customer-id>\` for a customer's accounts`] };
    },
  },
  customer: {
    summary: "One manager account (customer); default from the credentials",
    pos: ["[customer-id]"],
    api: "customer Customer/Query",
    examples: [`${BIN} customer 123456789`],
    async run({ api, pos, creds, env }) {
      const id = pos[0] ? normalizeId(pos[0]) : (creds.customer_id ?? env.MICROSOFT_ADS_CUSTOMER_ID);
      if (!id) throw usageError("no customer ID given and none saved", [`Usage: ${BIN} customer <customer-id>`, `Run \`${BIN} customers\` to list them`]);
      const d = await api("customer", "Customer/Query", { CustomerId: id }, { customerId: id });
      return { detail: d.Customer };
    },
  },
  campaigns: {
    summary: "Campaigns in an ad account",
    account: true,
    api: "campaign Campaigns/QueryByAccountId",
    fields: "Id,Name,Status,CampaignType,DailyBudget",
    flags: {
      type: { desc: "Campaign types, comma-separated", def: CAMPAIGN_TYPES, enum: ["Search", "Shopping", "Audience", "DynamicSearchAds", "PerformanceMax", "Hotel", "App"], multi: true },
      status: { desc: "Only this status", enum: CAMPAIGN_STATUS },
    },
    examples: [`${BIN} campaigns 987654321`, `${BIN} campaigns 987654321 --type Search --status Active`],
    async run({ api, account, flags }) {
      const d = await api("campaign", "Campaigns/QueryByAccountId", { AccountId: account, CampaignType: list(flags.type).join(","), ReturnAdditionalFields: CAMPAIGN_FIELDS }, { accountId: account });
      let items = d.Campaigns ?? [];
      if (flags.status) items = items.filter((c) => c && String(c.Status) === flags.status);
      return { items, label: "campaigns", subject: `in account ${account}${flags.status ? ` with status ${flags.status}` : ""}`, partial: d.__partial, help: [`Run \`${BIN} ad-groups ${account} <campaign-id>\` or \`${BIN} campaign-stats ${account}\``] };
    },
  },
  campaign: {
    summary: "One campaign's settings",
    account: true,
    pos: ["campaign-id"],
    api: "campaign Campaigns/QueryByIds",
    examples: [`${BIN} campaign 987654321 111222333`, `${BIN} campaign 111222333   # default account`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "Campaigns/QueryByIds", { AccountId: account, CampaignIds: [pos[0]], CampaignType: CAMPAIGN_TYPES, ReturnAdditionalFields: CAMPAIGN_FIELDS }, { accountId: account });
      return { detail: one(d.Campaigns, `campaign ${pos[0]}`, account, d.__partial), help: [`Run \`${BIN} ad-groups ${account} ${pos[0]}\``, `Run \`${BIN} targets ${account} ${pos[0]}\``] };
    },
  },
  "campaign-budgets": {
    summary: "Shared budgets in the account",
    account: true,
    api: "campaign Budgets/QueryByIds",
    fields: "Id,Name,Amount,BudgetType,AssociationCount",
    flags: { ids: { desc: "Budget IDs, comma-separated (default all)" } },
    examples: [`${BIN} campaign-budgets 987654321`],
    async run({ api, account, flags }) {
      const d = await api("campaign", "Budgets/QueryByIds", { BudgetIds: flags.ids ? list(flags.ids) : null }, { accountId: account });
      return { items: d.Budgets ?? [], label: "budgets", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  "bid-strategies": {
    summary: "Portfolio bid strategies in the account",
    account: true,
    api: "campaign BidStrategies/QueryByIds",
    fields: "Id,Name,BiddingScheme.Type,AssociatedCampaignType,AssociationCount",
    flags: { ids: { desc: "Bid strategy IDs, comma-separated (default all)" } },
    examples: [`${BIN} bid-strategies 987654321`],
    async run({ api, account, flags }) {
      const d = await api("campaign", "BidStrategies/QueryByIds", { BidStrategyIds: flags.ids ? list(flags.ids) : null }, { accountId: account });
      return { items: d.BidStrategies ?? [], label: "bid_strategies", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  "ad-groups": {
    summary: "Ad groups in a campaign",
    account: true,
    pos: ["campaign-id"],
    api: "campaign AdGroups/QueryByCampaignId",
    fields: "Id,Name,Status,CpcBid.Amount,Network",
    examples: [`${BIN} ad-groups 987654321 111222333`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "AdGroups/QueryByCampaignId", { CampaignId: pos[0], ReturnAdditionalFields: ADGROUP_FIELDS }, { accountId: account });
      return { items: d.AdGroups ?? [], label: "ad_groups", subject: `in campaign ${pos[0]}`, help: [`Run \`${BIN} ads ${account} <ad-group-id>\` or \`${BIN} keywords ${account} <ad-group-id>\``] };
    },
  },
  "ad-group": {
    summary: "One ad group's settings",
    account: true,
    pos: ["campaign-id", "ad-group-id"],
    api: "campaign AdGroups/QueryByIds",
    examples: [`${BIN} ad-group 987654321 111222333 444555666`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "AdGroups/QueryByIds", { CampaignId: pos[0], AdGroupIds: [pos[1]], ReturnAdditionalFields: ADGROUP_FIELDS }, { accountId: account });
      return { detail: one(d.AdGroups, `ad group ${pos[1]}`, account, d.__partial) };
    },
  },
  ads: {
    summary: "Ads in an ad group",
    account: true,
    pos: ["ad-group-id"],
    api: "campaign Ads/QueryByAdGroupId",
    fields: "Id,Type,Status,EditorialStatus,FinalUrls",
    flags: { type: { desc: "Ad types, comma-separated", def: AD_TYPES.join(","), enum: AD_TYPES, multi: true } },
    examples: [`${BIN} ads 987654321 444555666`, `${BIN} ads 987654321 444555666 --type ResponsiveSearch --fields Id,Headlines,Descriptions`],
    async run({ api, account, pos, flags }) {
      const d = await api("campaign", "Ads/QueryByAdGroupId", { AdGroupId: pos[0], AdTypes: list(flags.type) }, { accountId: account });
      return { items: d.Ads ?? [], label: "ads", subject: `in ad group ${pos[0]}`, help: [`Run \`${BIN} ad ${account} ${pos[0]} <ad-id>\` for an ad's full text`] };
    },
  },
  ad: {
    summary: "One ad in full (headlines, descriptions, URLs)",
    account: true,
    pos: ["ad-group-id", "ad-id"],
    api: "campaign Ads/QueryByIds",
    examples: [`${BIN} ad 987654321 444555666 777888999`],
    async run({ api, account, pos }) {
      // Omitting AdTypes makes the API fail with a misleading "Creating or updating ads of this type is not allowed."
      const d = await api("campaign", "Ads/QueryByIds", { AdGroupId: pos[0], AdIds: [pos[1]], AdTypes: AD_TYPES }, { accountId: account });
      return { detail: one(d.Ads, `ad ${pos[1]}`, account, d.__partial) };
    },
  },
  keywords: {
    summary: "Keywords in an ad group",
    account: true,
    pos: ["ad-group-id"],
    api: "campaign Keywords/QueryByAdGroupId",
    fields: "Id,Text,MatchType,Status,Bid.Amount",
    examples: [`${BIN} keywords 987654321 444555666`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "Keywords/QueryByAdGroupId", { AdGroupId: pos[0] }, { accountId: account });
      return { items: d.Keywords ?? [], label: "keywords", subject: `in ad group ${pos[0]}`, help: [`Run \`${BIN} keyword-stats ${account} --campaign <campaign-id> --ad-group ${pos[0]}\` for their performance`] };
    },
  },
  "negative-keywords": {
    summary: "Shared negative keyword lists, or the negatives on a campaign / ad group",
    account: true,
    api: "campaign SharedEntities/QueryByAccountId | NegativeKeywords/QueryByEntityIds",
    fields: "Id,Name,ItemCount,AssociationCount",
    flags: { campaign: { desc: "Negatives attached to this campaign" }, "ad-group": { desc: "Negatives attached to this ad group" } },
    examples: [`${BIN} negative-keywords 987654321`, `${BIN} negative-keywords 987654321 --campaign 111222333`],
    async run({ api, account, flags }) {
      const entity = flags.campaign || flags["ad-group"];
      if (entity) {
        const d = await api("campaign", "NegativeKeywords/QueryByEntityIds", { EntityIds: [entity], EntityType: flags.campaign ? "Campaign" : "AdGroup" }, { accountId: account });
        const items = (d.EntityNegativeKeywords ?? []).flatMap((e) => (e?.NegativeKeywords ?? []).map((k) => ({ ...k, EntityId: e.EntityId, EntityType: e.EntityType })));
        return { items, label: "negative_keywords", fields: "Id,Text,MatchType,EntityId", subject: `on ${flags.campaign ? "campaign" : "ad group"} ${entity}`, partial: d.__partial };
      }
      const d = await api("campaign", "SharedEntities/QueryByAccountId", { SharedEntityType: "NegativeKeywordList" }, { accountId: account });
      return { items: d.SharedEntities ?? [], label: "negative_keyword_lists", subject: `in account ${account}`, help: [`Run \`${BIN} negative-keyword-items ${account} <list-id>\` for a list's keywords`] };
    },
  },
  "negative-keyword-items": {
    summary: "Keywords in a shared negative keyword list",
    account: true,
    pos: ["list-id"],
    api: "campaign ListItems/QueryBySharedList",
    fields: "Id,Text,MatchType",
    examples: [`${BIN} negative-keyword-items 987654321 555`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "ListItems/QueryBySharedList", { SharedList: { Id: pos[0], Type: "NegativeKeywordList" }, SharedEntityScope: "Account" }, { accountId: account });
      return { items: d.ListItems ?? [], label: "negative_keywords", subject: `in list ${pos[0]}` };
    },
  },
  "negative-sites": {
    summary: "Websites excluded from campaigns (Audience Network placements)",
    account: true,
    pos: ["campaign-ids"],
    api: "campaign NegativeSites/QueryByCampaignIds",
    fields: "CampaignId,Site",
    examples: [`${BIN} negative-sites 987654321 111222333`, `${BIN} negative-sites 987654321 111,222`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "NegativeSites/QueryByCampaignIds", { AccountId: account, CampaignIds: list(pos[0]) }, { accountId: account });
      const items = (d.CampaignNegativeSites ?? []).flatMap((c) => (c?.NegativeSites ?? []).map((s) => ({ CampaignId: c.CampaignId, Site: s })));
      return { items, label: "negative_sites", subject: `on campaign ${pos[0]}`, partial: d.__partial };
    },
  },
  audiences: {
    summary: "Audiences (remarketing, in-market, custom, customer lists, …)",
    account: true,
    api: "campaign Audiences/QueryByIds",
    fields: "Id,Name,Type,AudienceNetworkSize,SearchSize",
    flags: { type: { desc: "Audience types, comma-separated", def: AUDIENCE_TYPES, enum: list(AUDIENCE_TYPES + ",CustomSegment"), multi: true } },
    examples: [`${BIN} audiences 987654321`, `${BIN} audiences 987654321 --type InMarket,Custom`],
    async run({ api, account, flags }) {
      const d = await api("campaign", "Audiences/QueryByIds", { AudienceIds: null, Type: list(flags.type).join(",") }, { accountId: account });
      return { items: d.Audiences ?? [], label: "audiences", subject: `in account ${account}`, partial: d.__partial, help: [`Run \`${BIN} report audience-performance ${account}\` for their performance`] };
    },
  },
  "user-lists": {
    summary: "Remarketing lists (remarketing, similar, customer lists)",
    account: true,
    api: "campaign Audiences/QueryByIds",
    fields: "Id,Name,Type,AudienceNetworkSize,MembershipDuration",
    examples: [`${BIN} user-lists 987654321`],
    async run({ api, account }) {
      const d = await api("campaign", "Audiences/QueryByIds", { AudienceIds: null, Type: "RemarketingList,SimilarRemarketingList,CustomerList" }, { accountId: account });
      return { items: d.Audiences ?? [], label: "user_lists", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  targets: {
    summary: "A campaign's targeting criteria of one type (locations, age, device, schedule, audiences…)",
    account: true,
    pos: ["campaign-id"],
    api: "campaign CampaignCriterions/QueryByIds",
    fields: "Id,Status,Criterion.Type,Criterion.DisplayName,CriterionBid.Multiplier",
    flags: { type: { desc: "Criterion type (one)", def: "Location", enum: CAMPAIGN_CRITERIA } },
    examples: [`${BIN} targets 987654321 111222333`, `${BIN} targets 987654321 111222333 --type Device --fields Id,Criterion.DeviceName,CriterionBid.Multiplier`],
    async run({ api, account, pos, flags }) {
      const d = await api("campaign", "CampaignCriterions/QueryByIds", { CampaignCriterionIds: null, CampaignId: pos[0], CriterionType: flags.type }, { accountId: account });
      return { items: d.CampaignCriterions ?? [], label: "targets", subject: `of type ${flags.type} on campaign ${pos[0]}`, partial: d.__partial, help: [`Try --type Age, Gender, Device, DayTime, Radius or Audience for other criteria`] };
    },
  },
  "ad-group-targets": {
    summary: "An ad group's targeting criteria of one type",
    account: true,
    pos: ["ad-group-id"],
    api: "campaign AdGroupCriterions/QueryByIds",
    fields: "Id,Status,Criterion.Type,Criterion.DisplayName,CriterionBid.Multiplier",
    flags: { type: { desc: "Criterion type (one)", def: "Location", enum: ADGROUP_CRITERIA } },
    examples: [`${BIN} ad-group-targets 987654321 444555666 --type Age`],
    async run({ api, account, pos, flags }) {
      const d = await api("campaign", "AdGroupCriterions/QueryByIds", { AdGroupCriterionIds: null, AdGroupId: pos[0], CriterionType: flags.type }, { accountId: account });
      return { items: d.AdGroupCriterions ?? [], label: "targets", subject: `of type ${flags.type} on ad group ${pos[0]}`, partial: d.__partial };
    },
  },
  "asset-groups": {
    summary: "Asset groups in a Performance Max campaign",
    account: true,
    pos: ["campaign-id"],
    api: "campaign AssetGroups/QueryByCampaignId",
    fields: "Id,Name,Status,EditorialStatus,FinalUrls",
    examples: [`${BIN} asset-groups 987654321 111222333`],
    async run({ api, account, pos }) {
      const d = await api("campaign", "AssetGroups/QueryByCampaignId", { CampaignId: pos[0] }, { accountId: account });
      return { items: d.AssetGroups ?? [], label: "asset_groups", subject: `in campaign ${pos[0]}`, partial: d.__partial, help: [`Run \`${BIN} report asset-group-performance ${account}\` for their performance`] };
    },
  },
  extensions: {
    summary: "Ad extensions (assets) in the account library",
    account: true,
    api: "campaign AdExtensionIds/QueryByAccountId + AdExtensions/QueryByIds",
    fields: "Id,Type,Status,Text,DisplayText",
    flags: { type: { desc: "Extension types, comma-separated", def: EXTENSION_TYPES, enum: list(EXTENSION_TYPES), multi: true } },
    examples: [`${BIN} extensions 987654321`, `${BIN} extensions 987654321 --type SitelinkAdExtension --fields Id,DisplayText,FinalUrls`],
    async run({ api, account, flags }) {
      const type = list(flags.type).join(",");
      const ids = (await api("campaign", "AdExtensionIds/QueryByAccountId", { AccountId: account, AdExtensionType: type, AssociationType: null }, { accountId: account })).AdExtensionIds ?? [];
      const items = [];
      for (let i = 0; i < ids.length; i += 100) {
        const d = await api("campaign", "AdExtensions/QueryByIds", { AccountId: account, AdExtensionIds: ids.slice(i, i + 100), AdExtensionType: type }, { accountId: account });
        items.push(...(d.AdExtensions ?? []));
      }
      return { items, label: "extensions", subject: `in account ${account}`, help: [`Run \`${BIN} extension-associations ${account} --ids <campaign-ids>\` to see where they are attached`] };
    },
  },
  "extension-associations": {
    summary: "Which ad extensions are attached to given campaigns / ad groups / the account",
    account: true,
    api: "campaign AdExtensionsAssociations/Query",
    fields: "EntityId,AdExtension.Id,AdExtension.Type,EditorialStatus",
    flags: {
      ids: { desc: "Campaign, ad group or account IDs, comma-separated", required: true },
      entity: { desc: "What the IDs are", def: "Campaign", enum: ["Campaign", "AdGroup", "Account"] },
      type: { desc: "Extension types, comma-separated", def: EXTENSION_TYPES, enum: list(EXTENSION_TYPES), multi: true },
    },
    examples: [`${BIN} extension-associations 987654321 --ids 111222333`, `${BIN} extension-associations 987654321 --ids 444555666 --entity AdGroup`],
    async run({ api, account, flags }) {
      const d = await api("campaign", "AdExtensionsAssociations/Query", { AccountId: account, AdExtensionType: list(flags.type).join(","), AssociationType: flags.entity, EntityIds: list(flags.ids) }, { accountId: account });
      const items = (d.AdExtensionAssociationCollection ?? []).flatMap((c) => c?.AdExtensionAssociations ?? []);
      return { items, label: "associations", subject: `for ${flags.entity} ${flags.ids}`, partial: d.__partial };
    },
  },
  "conversion-goals": {
    summary: "Conversion goals and their tracking status",
    account: true,
    api: "campaign ConversionGoals/QueryByIds | ConversionGoals/QueryByTagIds",
    fields: "Id,Name,Type,Status,TrackingStatus",
    flags: {
      type: { desc: "Goal types, comma-separated", def: GOAL_TYPES, enum: list(GOAL_TYPES + ",InStoreTransaction,AppDownload"), multi: true },
      "tag-ids": { desc: "Only goals on these UET tag IDs, comma-separated" },
    },
    examples: [`${BIN} conversion-goals 987654321`, `${BIN} conversion-goals 987654321 --type Event --tag-ids 12345`],
    async run({ api, account, flags }) {
      const types = list(flags.type).join(",");
      const d = flags["tag-ids"]
        ? await api("campaign", "ConversionGoals/QueryByTagIds", { TagIds: list(flags["tag-ids"]), ConversionGoalTypes: types }, { accountId: account })
        : await api("campaign", "ConversionGoals/QueryByIds", { ConversionGoalIds: null, ConversionGoalTypes: types }, { accountId: account });
      return { items: d.ConversionGoals ?? [], label: "conversion_goals", subject: `in account ${account}`, partial: d.__partial, help: [`Run \`${BIN} uet-tags ${account}\` to check the tags behind them`] };
    },
  },
  "uet-tags": {
    summary: "UET (Universal Event Tracking) tags and whether they fire",
    account: true,
    api: "campaign UetTags/QueryByIds",
    fields: "Id,Name,TrackingStatus,Description",
    examples: [`${BIN} uet-tags 987654321`, `${BIN} uet-tags 987654321 --fields Id,TrackingScript --full`],
    async run({ api, account }) {
      const d = await api("campaign", "UetTags/QueryByIds", { TagIds: null }, { accountId: account });
      return { items: d.UetTags ?? [], label: "uet_tags", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  labels: {
    summary: "Labels in the account",
    account: true,
    api: "campaign Labels/QueryByIds",
    fields: "Id,Name,ColorCode,Description",
    examples: [`${BIN} labels 987654321`],
    async run({ api, account }) {
      const d = await api("campaign", "Labels/QueryByIds", { LabelIds: null }, { accountId: account });
      return { items: d.Labels ?? [], label: "labels", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  experiments: {
    summary: "Campaign experiments (A/B tests) in the account",
    account: true,
    api: "campaign Experiments/QueryByIds",
    fields: "Id,Name,ExperimentStatus,BaseCampaignId,TrafficSplitPercent",
    examples: [`${BIN} experiments 987654321`],
    async run({ api, account }) {
      const d = await api("campaign", "Experiments/QueryByIds", { ExperimentIds: null }, { accountId: account });
      return { items: d.Experiments ?? [], label: "experiments", subject: `in account ${account}`, partial: d.__partial };
    },
  },
  recommendations: {
    summary: "Microsoft's optimization recommendations of one type",
    account: true,
    api: "adInsight Recommendations/Query",
    fields: "RecommendationId,RecommendationType,CampaignId,AdGroupId,EstimatedIncreaseInClicks",
    flags: {
      type: { desc: "Recommendation type (see Microsoft's Recommendation docs)", def: "ResponsiveSearchAdsOpportunity" },
      campaign: { desc: "Only this campaign" },
      "ad-group": { desc: "Only this ad group (needs --campaign)" },
    },
    examples: [`${BIN} recommendations 987654321`, `${BIN} recommendations 987654321 --campaign 111222333`],
    async run({ api, account, flags }) {
      if (flags["ad-group"] && !flags.campaign) throw usageError("--ad-group also needs --campaign");
      const d = await api("adInsight", "Recommendations/Query", { CampaignId: flags.campaign ?? null, AdGroupId: flags["ad-group"] ?? null, RecommendationType: flags.type }, { accountId: account });
      return { items: d.Recommendations ?? [], label: "recommendations", subject: `of type ${flags.type} in account ${account}` };
    },
  },
  "budget-opportunities": {
    summary: "Budget increases Microsoft estimates would add clicks",
    account: true,
    api: "adInsight BudgetOpportunities/Query",
    fields: "CampaignId,CurrentBudget,RecommendedBudget,IncreaseInClicks,IncreaseInImpressions",
    flags: { campaign: { desc: "Only this campaign (default all)" } },
    examples: [`${BIN} budget-opportunities 987654321`],
    async run({ api, account, flags }) {
      const d = await api("adInsight", "BudgetOpportunities/Query", { CampaignId: flags.campaign ?? null }, { accountId: account });
      return { items: d.Opportunities ?? [], label: "opportunities", subject: `in account ${account}` };
    },
  },
  "keyword-ideas": {
    summary: "Keyword ideas with monthly searches, competition and suggested bid (Keyword Planner)",
    account: true,
    pos: ["keyword..."],
    api: "adInsight KeywordIdeas/Query",
    fields: "Keyword,AvgMonthlySearches,LastMonthSearches,Competition,SuggestedBid",
    flags: {
      language: { desc: "Language name", def: "English" },
      location: { desc: "Location IDs, comma-separated (190 = United States)", def: "190" },
      network: { desc: "Search network", def: NETWORKS[0], enum: NETWORKS },
      url: { desc: "Also seed from this landing page" },
      "no-expand": { desc: "Only return the seed keywords' own metrics", bool: true },
    },
    examples: [`${BIN} keyword-ideas 987654321 "running shoes"`, `${BIN} keyword-ideas "crm software" "sales crm" --location 190 --limit 100`],
    async run({ api, account, pos, flags }) {
      const params = [
        { Type: "QuerySearchParameter", Queries: pos },
        { Type: "LanguageSearchParameter", Languages: [{ Type: "LanguageCriterion", Language: flags.language }] },
        { Type: "LocationSearchParameter", Locations: list(flags.location).map((id) => ({ Type: "LocationCriterion", LocationId: id })) },
        { Type: "NetworkSearchParameter", Network: { Type: "NetworkCriterion", Network: flags.network } },
      ];
      if (flags.url) params.push({ Type: "UrlSearchParameter", Url: flags.url });
      const d = await api("adInsight", "KeywordIdeas/Query", { ExpandIdeas: !flags["no-expand"], IdeaAttributes: ["Keyword", "Competition", "MonthlySearchCounts", "SuggestedBid", "AdImpressionShare"], SearchParameters: params }, { accountId: account });
      const items = (d.KeywordIdeas ?? []).filter(Boolean).map((k) => {
        const m = (k.MonthlySearchCounts ?? []).map(Number);
        return { ...k, AvgMonthlySearches: m.length ? Math.round(m.reduce((a, b) => a + b, 0) / m.length) : null, LastMonthSearches: m[0] ?? null }; // [0] is the most recent month
      });
      return { items, label: "keyword_ideas", subject: `for ${pos.join(", ")}` };
    },
  },
};

async function listAccounts(api, page = 0, allStatuses = false) {
  // SearchAccounts only takes Equals on AccountLifeCycleStatus, so scope by user and filter statuses here.
  const user = await api("customer", "User/Query", { UserId: null });
  const userId = user.User?.Id;
  if (!userId) throw new AxiError("could not resolve the signed-in user's ID", "API_ERROR", [`Run \`${BIN} user\``]);
  const d = await api("customer", "Accounts/Search", { PageInfo: { Index: page, Size: 1000 }, Predicates: [{ Field: "UserId", Operator: "Equals", Value: String(userId) }] });
  const all = d.Accounts ?? [];
  const items = allStatuses ? all : all.filter((a) => a && (a.AccountLifeCycleStatus === "Active" || a.AccountLifeCycleStatus === "Pause"));
  items.pageFull = all.length === 1000;
  return items;
}

function one(items, what, account, partial) {
  const x = (items ?? []).find(Boolean);
  if (x) return x;
  const why = partial?.length ? `: ${partial.map((e) => `${e.code}: ${e.message}`).join("; ")}` : "";
  throw new AxiError(`${what} not found in account ${account}${why}`, "NOT_FOUND", ["Check the IDs: list the parent first (campaigns → ad-groups → ads/keywords)"]);
}

// ---- reports -------------------------------------------------------------------------------------------------------

const kebab = (t) => t.replace(/ReportRequest$/, "").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const REPORT_BY_NAME = Object.fromEntries(Object.keys(REPORTS.types).map((t) => [kebab(t), t]));
// Small default column sets (every name checked against the WSDL enums in reports.json); --columns overrides.
const PERF = ["Impressions", "Clicks", "Spend", "Conversions"];
const DEFAULT_COLUMNS = {
  AccountPerformanceReportRequest: ["TimePeriod", "AccountId", "AccountName", "Impressions", "Clicks", "Ctr", "Spend", "AverageCpc", "Conversions", "Revenue"],
  CampaignPerformanceReportRequest: ["TimePeriod", "AccountId", "CampaignId", "CampaignName", "CampaignStatus", "Impressions", "Clicks", "Ctr", "Spend", "AverageCpc", "Conversions", "ConversionRate", "CostPerConversion", "Revenue"],
  AdGroupPerformanceReportRequest: ["TimePeriod", "AccountId", "CampaignId", "CampaignName", "AdGroupId", "AdGroupName", "Status", "Impressions", "Clicks", "Ctr", "Spend", "AverageCpc", "Conversions", "ConversionRate", "CostPerConversion"],
  AdPerformanceReportRequest: ["TimePeriod", "AccountId", "CampaignId", "CampaignName", "AdGroupId", "AdGroupName", "AdId", "AdTitle", "AdType", "AdStatus", "Impressions", "Clicks", "Ctr", "Spend", "AverageCpc", "Conversions"],
  KeywordPerformanceReportRequest: ["TimePeriod", "AccountId", "CampaignId", "CampaignName", "AdGroupId", "AdGroupName", "Keyword", "KeywordId", "KeywordStatus", "Impressions", "Clicks", "Ctr", "Spend", "AverageCpc", "Conversions", "QualityScore"],
  SearchQueryPerformanceReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "SearchQuery", "Keyword", "DeliveredMatchType", ...PERF],
  GeographicPerformanceReportRequest: ["TimePeriod", "CampaignName", "Country", "State", "City", "LocationType", ...PERF],
  UserLocationPerformanceReportRequest: ["TimePeriod", "CampaignName", "Country", "State", "City", ...PERF],
  AgeGenderAudienceReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "AgeGroup", "Gender", ...PERF],
  AudiencePerformanceReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "AudienceId", "AudienceName", "AssociationStatus", ...PERF],
  AdExtensionByAdReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "AdId", "AdExtensionType", "AdExtensionId", ...PERF],
  AdExtensionDetailReportRequest: ["TimePeriod", "CampaignName", "AdExtensionType", "AdExtensionId", "AdExtensionPropertyValue", "Impressions", "Clicks"],
  ShareOfVoiceReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "Keyword", "ImpressionSharePercent", "ImpressionLostToBudgetPercent", "ImpressionLostToRankAggPercent", "Impressions", "Clicks"],
  ProductDimensionPerformanceReportRequest: ["TimePeriod", "CampaignName", "Brand", "MerchantProductId", "Title", ...PERF, "Revenue"],
  ProductPartitionPerformanceReportRequest: ["TimePeriod", "CampaignName", "AdGroupName", "ProductGroup", "PartitionType", ...PERF],
  ProductSearchQueryPerformanceReportRequest: ["TimePeriod", "CampaignName", "SearchQuery", "MerchantProductId", "Title", ...PERF],
  AssetGroupPerformanceReportRequest: ["TimePeriod", "CampaignName", "AssetGroupId", "AssetGroupName", "AssetGroupStatus", ...PERF],
  BudgetSummaryReportRequest: ["Date", "CampaignName", "CurrencyCode", "DailySpend", "MonthlyBudget"],
};
const SEGMENTS = { device: "DeviceType", network: "Network", device_os: "DeviceOS", top_vs_other: "TopVsOther", bid_match_type: "BidMatchType", delivered_match_type: "DeliveredMatchType" };

const REPORT_FLAGS = {
  start: { desc: "Start date YYYY-MM-DD (with --end; default --period LastSevenDays)" },
  end: { desc: "End date YYYY-MM-DD (default today when --start is set)" },
  period: { desc: "Predefined range instead of dates", enum: REPORTS.periods },
  granularity: { desc: "Aggregation", def: "Daily", enum: REPORTS.aggregations },
  columns: { desc: "Report columns, comma-separated (see --help of the report type)" },
  campaign: { desc: "Only these campaign IDs, comma-separated" },
  "ad-group": { desc: "Only this ad group (needs one --campaign)" },
  timeout: { desc: "Seconds to wait for the report", def: 120 },
  async: { desc: "Submit only; print the report ID for report-status / report-download", bool: true },
  limit: { desc: "Rows to show", def: DEFAULT_LIMIT },
  full: COMMON.full,
  credentials: COMMON.credentials,
};

function resolveReportType(name) {
  if (!name) return undefined;
  if (REPORTS.types[name]) return name;
  if (REPORTS.types[`${name}ReportRequest`]) return `${name}ReportRequest`;
  return REPORT_BY_NAME[name];
}

function reportTypesView() {
  return {
    count: `${Object.keys(REPORTS.types).length} report types (from the Reporting Service v13 WSDL)`,
    report_types: Object.keys(REPORTS.types).map((t) => ({ name: kebab(t), default_columns: DEFAULT_COLUMNS[t] ? "yes" : "no (--columns)" })),
    help: [`Run \`${BIN} report <name> --help\` for its columns`, `Run \`${BIN} report search-query-performance <account-id> --period Last30Days\``],
  };
}

function reportHelp(type, name = `report ${kebab(type)}`) {
  const t = REPORTS.types[type];
  const flags = {};
  for (const [k, f] of Object.entries(REPORT_FLAGS)) {
    if ((k === "granularity" && !t.aggregation) || (["start", "end", "period"].includes(k) && !t.time)) continue;
    if ((k === "campaign" && t.scope === "AccountReportScope") || (k === "ad-group" && t.scope !== "AccountThroughAdGroupReportScope")) continue;
    flags[`--${k}`] = [f.desc, f.def !== undefined ? `default ${f.def}` : "", f.enum && k !== "period" ? `one of ${f.enum.join("|")}` : ""].filter(Boolean).join("; ");
  }
  if (t.time) flags["--period"] += `; one of ${REPORTS.periods.join("|")}`;
  return {
    command: name,
    type,
    usage: `${BIN} ${name} [account-id] [--start YYYY-MM-DD --end YYYY-MM-DD | --period P] [--flag value]…`,
    default_columns: DEFAULT_COLUMNS[type]?.join(",") ?? "none: --columns is required",
    columns: t.columns.join(","),
    flags,
    examples: [`${BIN} ${name} 987654321`, `${BIN} ${name} 987654321 --start 2026-01-01 --end 2026-01-31 --granularity Summary`],
  };
}

/** Validate everything about a report request before any credentials or network are touched. */
function planReport(type, flags, extraColumns = []) {
  const t = REPORTS.types[type];
  const name = kebab(type);
  let columns;
  if (flags.columns) columns = list(flags.columns);
  else if (DEFAULT_COLUMNS[type]) columns = [...DEFAULT_COLUMNS[type], ...extraColumns];
  else throw usageError(`report ${name} has no default columns: pass --columns`, [`e.g. --columns ${t.columns.slice(0, 5).join(",")}`, `Run \`${BIN} report ${name} --help\` for every column`]);
  const bad = columns.filter((c) => !t.columns.includes(c));
  if (bad.length) throw usageError(`unknown column${bad.length > 1 ? "s" : ""} for ${name}: ${bad.join(", ")}`, [`Run \`${BIN} report ${name} --help\` for valid columns`]);
  const aggregation = t.aggregation ? flags.granularity : undefined;
  if (aggregation === "Summary" && !flags.columns) columns = columns.filter((c) => c !== "TimePeriod"); // TimePeriod is invalid with Summary
  let time;
  if (t.time) {
    if (flags.period && (flags.start || flags.end)) throw usageError("use --period or --start/--end, not both");
    if (flags.end && !flags.start) throw usageError("--end needs --start");
    time = flags.start ? { start: flags.start, end: flags.end ?? new Date().toISOString().slice(0, 10) } : { period: flags.period ?? "LastSevenDays" };
  }
  if (time && !time.period) buildReportRequest({ type, columns, time }); // checks the date format
  const campaigns = flags.campaign ? list(flags.campaign) : [];
  if (flags["ad-group"]) {
    if (t.scope !== "AccountThroughAdGroupReportScope") throw usageError(`report ${name} cannot be scoped to an ad group`);
    if (campaigns.length !== 1) throw usageError("--ad-group needs exactly one --campaign (the report scope needs both)");
  } else if (campaigns.length && t.scope === "AccountReportScope") throw usageError(`report ${name} is account-level and cannot be scoped to campaigns`);
  return { type, name, columns, aggregation, time, campaigns, adGroup: flags["ad-group"] };
}

async function runReport({ plan, ctx, argv, flags, account, api }) {
  const { type, name, columns, aggregation, time, campaigns, adGroup } = plan;
  let scope;
  if (adGroup) scope = { AdGroups: [{ AccountId: account, CampaignId: campaigns[0], AdGroupId: adGroup }] };
  else if (campaigns.length) scope = { Campaigns: campaigns.map((c) => ({ AccountId: account, CampaignId: c })) };
  const body = buildReportRequest({ type, columns, aggregation, accountId: account, time, scope });
  const sub = await api("reporting", "GenerateReport/Submit", body, { accountId: account });
  const id = sub.ReportRequestId;
  if (!id) throw new AxiError("report submission returned no ReportRequestId", "REPORT_ERROR", ["Retry; if it persists, check the columns and scope"]);
  const meta = { report: name, account, ...(time ? (time.period ? { period: time.period } : { start: time.start, end: time.end }) : {}), ...(aggregation ? { granularity: aggregation } : {}) };
  if (flags.async) {
    return { ...meta, report_request_id: id, status: "Submitted", help: [`Run \`${BIN} report-status ${id} --account-id ${account}\``, `Run \`${BIN} report-download ${id} --account-id ${account}\` once it is Success`] };
  }
  const interval = Number(ctx.env.MICROSOFT_ADS_POLL_MS ?? 2000);
  const deadline = Date.now() + Number(flags.timeout) * 1000;
  const started = Date.now();
  for (;;) {
    const s = await poll(api, id, account);
    if (s.Status === "Success") return { ...meta, report_request_id: id, ...(await rowsView(s.ReportDownloadUrl, ctx, flags, argv, `for ${name} in account ${account}`)) };
    if (s.Status === "Error") throw new AxiError(`report ${id} failed on Microsoft's side (status Error)`, "REPORT_ERROR", ["Check that the columns can be combined (some need others, e.g. TimePeriod)", `Run \`${BIN} report ${name} --help\``]);
    if (Date.now() > deadline) {
      throw new AxiError(`report ${id} still ${s.Status} after ${flags.timeout}s`, "REPORT_TIMEOUT", [`Run \`${BIN} report-download ${id} --account-id ${account}\` later`, "Or pass a larger --timeout"]);
    }
    process.stderr.write(`report ${id}: ${s.Status} (${Math.round((Date.now() - started) / 1000)}s)\n`);
    await sleep(interval);
  }
}

async function poll(api, id, account) {
  const d = await api("reporting", "GenerateReport/Poll", { ReportRequestId: id }, { accountId: account });
  return d.ReportRequestStatus ?? { Status: "Unknown" };
}

async function rowsView(url, ctx, flags, argv, subject) {
  let rows = [];
  if (url) {
    let res;
    try {
      res = await ctx.fetchImpl(url);
    } catch (err) {
      throw new AxiError(`could not download the report: ${err.message}`, "NETWORK_ERROR", ["Retry with report-download <id>"]);
    }
    if (!res.ok) throw new AxiError(`report download failed: HTTP ${res.status}`, "REPORT_ERROR", ["The download URL expires after a few minutes: run report-download <id> again"]);
    rows = csvToObjects(unzipFirstEntry(Buffer.from(await res.arrayBuffer())).toString("utf8"));
  }
  if (!rows.length) return { rows: `0 rows ${subject} (no delivery in the range)` }; // Success without a URL means no data
  const limit = Math.max(1, Number(flags.limit) || DEFAULT_LIMIT);
  const out = { count: rows.length > limit ? `${limit} of ${rows.length} rows` : `${rows.length} rows`, rows: truncate(rows.slice(0, limit), flags.full) };
  const help = [];
  if (rows.length > limit) help.push(`Run \`${BIN} ${argv.join(" ")} --limit ${rows.length}\` for every row`);
  help.push("Values are strings from the CSV; money is in the account currency (not micros)");
  out.help = help;
  return out;
}

function statsAlias(type, summary, segs) {
  return { summary, report: type, segments: segs, flags: { segments: { desc: `Extra breakdowns, comma-separated: ${segs.join(", ")}` } } };
}
const STATS = {
  "campaign-stats": statsAlias("CampaignPerformanceReportRequest", "Campaign performance (report: submit, poll, download)", ["device", "network", "device_os", "top_vs_other"]),
  "ad-group-stats": statsAlias("AdGroupPerformanceReportRequest", "Ad group performance", ["device", "network", "device_os", "top_vs_other"]),
  "ad-stats": statsAlias("AdPerformanceReportRequest", "Ad performance", ["device", "network", "device_os", "top_vs_other"]),
  "keyword-stats": statsAlias("KeywordPerformanceReportRequest", "Keyword performance with quality score", ["device", "network", "device_os", "top_vs_other", "bid_match_type", "delivered_match_type"]),
  "search-terms": statsAlias("SearchQueryPerformanceReportRequest", "Search terms that triggered ads (search query report)", ["device", "network", "device_os", "top_vs_other", "bid_match_type"]),
};

function parseReportArgs(name, args, extraFlags = {}) {
  return parse(name, { flags: { ...REPORT_FLAGS, ...extraFlags }, noCommon: true }, args);
}

async function withApi(ctx, flags, fn) {
  const creds = await loadCredentials({ flags, env: ctx.env, fetchImpl: ctx.fetchImpl });
  return fn(client(creds, ctx), creds);
}

const REPORT_SPEC = { account: true, pos: [] };

// ---- api escape hatch ----------------------------------------------------------------------------------------------

function assertReadOnly(path) {
  const last = path.split("/").pop() || "";
  if (!(/^(Query|Search|Poll|Find|Download)/i.test(last) || path.startsWith("GenerateReport/"))) {
    throw usageError(`refusing \`${path}\`: only read operations (…/Query*, Search, Find, Poll, Download*, GenerateReport/*) are allowed`, ["This CLI is read-only by design"]);
  }
}

// ---- views ---------------------------------------------------------------------------------------------------------

async function home(ctx) {
  const found = (() => {
    try {
      return locate({ env: ctx.env });
    } catch (err) {
      return { source: null, missing: err.message };
    }
  })();
  const out = { auth: describe(found) };
  if (found.source) {
    try {
      await withApi(ctx, {}, async (api) => {
        const items = await listAccounts(api);
        const { out: o } = shapeList(items, { flags: { limit: 10 }, label: "accounts", fields: "Id,Name,AccountLifeCycleStatus,CurrencyCode", subject: "for this user", argv: ["accounts"] });
        Object.assign(out, o);
      });
    } catch (err) {
      out.accounts = `unavailable: ${err.message}`;
      if (err.suggestions?.length) out.fix = err.suggestions[0];
    }
  }
  out.help = found.source
    ? [`Run \`${BIN} campaigns <account-id>\` to list campaigns`, `Run \`${BIN} campaign-stats <account-id> --period Last30Days\``, `Run \`${BIN} report\` for every report type`, `Run \`${BIN} --help\` for all commands`]
    : [LOGIN_HINT, `Run \`${BIN} auth login --help\` for where to get the developer token and client ID`];
  return out;
}

const AUTH_LOGIN_FLAGS = {
  "developer-token": { desc: "Microsoft Advertising developer token (https://developers.ads.microsoft.com/Account)" },
  "client-id": { desc: "OAuth client ID: an Entra app registration (or a Google OAuth client with --identity-provider google)" },
  "client-secret": { desc: "Client secret (web-app registrations; required for Google clients)" },
  "identity-provider": { desc: "microsoft or google (if you sign in to Microsoft Advertising with Google)", def: "microsoft", enum: ["microsoft", "google"] },
  tenant: { desc: "Entra tenant", def: "common" },
  "customer-id": { desc: "Default manager account (customer) ID to save" },
  "account-id": { desc: "Default ad account ID to save" },
  port: { desc: "Local redirect port (0 = any free port)", def: 0 },
  "no-browser": { desc: "Print the sign-in URL instead of opening a browser", bool: true },
  manual: { desc: "No browser on this machine: print a sign-in link to open on any device (step 1 of 2)", bool: true },
  code: { desc: "Step 2: the URL the browser landed on after --manual (or just its code)" },
};

async function authCommand(args, ctx) {
  const [sub, ...rest] = args;
  if (!sub || sub === "status") {
    if (rest.includes("--help")) return { command: "auth status", description: "Where credentials come from and whether the token is valid (no network call)", usage: `${BIN} auth status [--credentials <path>]` };
    const { flags } = parse("auth status", { flags: {}, noCommon: true }, rest);
    const found = locate({ flags, env: ctx.env });
    return { auth: describe(found), help: found.source ? [`Run \`${BIN} user\` to test the token against the API`] : [LOGIN_HINT] };
  }
  if (sub === "login") {
    const spec = { summary: "Browser OAuth2 sign-in; saves credentials with a refresh token", flags: AUTH_LOGIN_FLAGS, noCommon: true, examples: [`${BIN} auth login --developer-token <token> --client-id <entra-app-id>`, `${BIN} auth login --identity-provider google --developer-token <token> --client-id <id>.apps.googleusercontent.com --client-secret <secret>`, `${BIN} auth login --no-browser --account-id 987654321`] };
    if (rest.includes("--help")) {
      return {
        ...commandHelp("auth login", spec),
        setup: [
          "Developer token: Microsoft Advertising Developer Portal → request a token (universal recommended)",
          "Client ID: Entra admin center → App registrations → New → Authentication → Mobile and desktop applications, redirect URI http://localhost (no secret needed)",
          "Google sign-in users: use a Google Desktop OAuth client and --identity-provider google",
        ],
      };
    }
    const { flags } = parse("auth login", spec, rest);
    const done = await login(flags, { flags, env: ctx.env, fetchImpl: ctx.fetchImpl });
    if (done.url) return { step: "1 of 2: open this link on any device and sign in", url: done.url, help: [`The browser then fails to open localhost: that is expected. Copy the URL from its address bar and run \`${BIN} auth login --code "<that url>"\``] };
    return { auth: "saved", path: done.path, identity_provider: flags["identity-provider"], help: [`Run \`${BIN}\` to see your accounts`] };
  }
  throw usageError(`unknown auth subcommand \`${sub}\``, [`Use \`${BIN} auth login\` or \`${BIN} auth status\``]);
}

const TOP_HELP = `usage: ${BIN} <command> [account-id] [ids…] [--flag value]…
       ${BIN}                         home: auth status and your ad accounts
       ${BIN} <command> --help        flags, defaults, examples
read-only Microsoft Advertising (Bing Ads) REST API v13
account:   user, accounts, account, account-hierarchy, customers, customer
structure: campaigns, campaign, campaign-budgets, bid-strategies, ad-groups, ad-group, ads, ad, keywords,
           asset-groups, targets, ad-group-targets, negative-keywords, negative-keyword-items, negative-sites
assets:    extensions, extension-associations, audiences, user-lists, labels, experiments
tracking:  conversion-goals, uet-tags
insights:  recommendations, budget-opportunities, keyword-ideas
reports:   campaign-stats, ad-group-stats, ad-stats, keyword-stats, search-terms,
           report [<type>] (every Reporting v13 type), report-status, report-download
other:     auth login|status, api <service> <path> --body <json> (read-only escape hatch)
account-id: the first argument, or the saved default (auth login --account-id) / MICROSOFT_ADS_ACCOUNT_ID
list flags: --fields a,b.c|all, --limit N (default ${DEFAULT_LIMIT}), --full; every command: --credentials <path>
env: MICROSOFT_ADS_CREDENTIALS, MICROSOFT_ADS_ACCESS_TOKEN + MICROSOFT_ADS_DEVELOPER_TOKEN, MICROSOFT_ADS_ACCOUNT_ID, MICROSOFT_ADS_CUSTOMER_ID
`;

export async function main({ argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, stdout } = {}) {
  const ctx = { env, fetchImpl };
  const commands = {};

  for (const [name, spec] of Object.entries(C)) {
    commands[name] = async (args) => {
      if (args.includes("--help")) return commandHelp(name, spec);
      const { flags, pos } = parse(name, spec, args);
      const split = splitPos(name, spec, pos);
      return withApi(ctx, flags, async (api, creds) => {
        const account = spec.account ? accountOf(name, spec, split.account, creds, env) : undefined;
        const r = await spec.run({ api, account, pos: split.pos, flags, creds, env });
        if (r.detail !== undefined) return { ...shapeDetail(r.detail, flags), ...(r.help ? { help: r.help } : {}) };
        const { out, help } = shapeList(r.items, { flags, label: r.label, fields: r.fields ?? spec.fields, subject: r.subject, argv: [name, ...args], partial: r.partial });
        const allHelp = [...help, ...(r.help ?? [])];
        return allHelp.length ? { ...out, help: allHelp } : out;
      });
    };
  }

  for (const [name, s] of Object.entries(STATS)) {
    const t = REPORTS.types[s.report];
    commands[name] = async (args) => {
      if (args.includes("--help")) return { ...reportHelp(s.report, name), description: s.summary, segments: s.segments.join(", ") };
      const { flags, pos } = parseReportArgs(name, args, s.flags);
      const split = splitPos(name, REPORT_SPEC, pos);
      const badSeg = list(flags.segments ?? "").filter((x) => !s.segments.includes(x.toLowerCase()) && !t.columns.includes(x));
      if (badSeg.length) throw usageError(`unknown segment: ${badSeg.join(", ")}`, [`segments: ${s.segments.join(", ")}`]);
      const plan = planReport(s.report, flags, list(flags.segments ?? "").map((x) => SEGMENTS[x.toLowerCase()] || x));
      return withApi(ctx, flags, async (api, creds) => {
        const account = accountOf(name, REPORT_SPEC, split.account, creds, env);
        return runReport({ plan, ctx, argv: [name, ...args], flags, account, api });
      });
    };
  }

  commands.reports = async () => reportTypesView();
  commands.report = async (args) => {
    // Forms: report | report <type> [account] … | report [account] --type <XReportRequest> … (microsoft-ads-cli's form)
    const typeIdx = args.findIndex((a) => a === "--type" || a.startsWith("--type="));
    let typeName;
    let rest = [...args];
    if (typeIdx >= 0) {
      const [flag] = rest.splice(typeIdx, 1);
      typeName = flag.includes("=") ? flag.split("=")[1] : rest.splice(typeIdx, 1)[0];
    } else if (rest[0] && !rest[0].startsWith("--") && !isId(rest[0])) typeName = rest.shift();
    if (!typeName) {
      if (rest.length && !rest.every((a) => a === "--help")) throw usageError("which report? `report <type> [account-id]`", [`Run \`${BIN} report\` for the list`]);
      return reportTypesView();
    }
    const type = resolveReportType(typeName);
    if (!type) {
      const near = Object.keys(REPORT_BY_NAME).filter((n) => n.includes(typeName.toLowerCase().split("-")[0])).slice(0, 8);
      throw usageError(`unknown report type \`${typeName}\``, [near.length ? `close: ${near.join(", ")}` : `Run \`${BIN} report\` for every type`]);
    }
    if (rest.includes("--help")) return reportHelp(type);
    const name = `report ${kebab(type)}`;
    const { flags, pos } = parseReportArgs(name, rest);
    const split = splitPos(name, REPORT_SPEC, pos);
    const plan = planReport(type, flags);
    return withApi(ctx, flags, async (api, creds) => {
      const account = accountOf(name, REPORT_SPEC, split.account, creds, env);
      return runReport({ plan, ctx, argv: ["report", kebab(type), ...rest], flags, account, api });
    });
  };

  const statusFlags = { flags: { "account-id": { desc: "Ad account ID the report belongs to (default: saved account)" }, limit: REPORT_FLAGS.limit, full: COMMON.full }, noCommon: true };
  commands["report-status"] = async (args) => {
    if (args.includes("--help")) return { command: "report-status", usage: `${BIN} report-status <report-request-id> [--account-id <id>]`, description: "Status of a report submitted with --async" };
    const { flags, pos } = parse("report-status", statusFlags, args);
    if (pos.length !== 1) throw usageError("missing <report-request-id>", [`Usage: ${BIN} report-status <report-request-id> [--account-id <id>]`]);
    return withApi(ctx, flags, async (api) => {
      const s = await poll(api, pos[0], flags["account-id"]);
      return {
        report_request_id: pos[0],
        status: s.Status,
        download: s.ReportDownloadUrl ? "ready" : s.Status === "Success" ? "none (no data in range)" : "not yet",
        help: s.Status === "Success" ? [`Run \`${BIN} report-download ${pos[0]}${flags["account-id"] ? ` --account-id ${flags["account-id"]}` : ""}\``] : [`Run \`${BIN} report-status ${pos[0]}\` again in a few seconds`],
      };
    });
  };
  commands["report-download"] = async (args) => {
    if (args.includes("--help")) return { command: "report-download", usage: `${BIN} report-download <report-request-id> [--account-id <id>] [--limit N]`, description: "Download and parse a finished report" };
    const { flags, pos } = parse("report-download", statusFlags, args);
    if (pos.length !== 1) throw usageError("missing <report-request-id>", [`Usage: ${BIN} report-download <report-request-id> [--account-id <id>]`]);
    return withApi(ctx, flags, async (api) => {
      const s = await poll(api, pos[0], flags["account-id"]);
      if (s.Status !== "Success") throw new AxiError(`report ${pos[0]} is not ready (status ${s.Status})`, s.Status === "Error" ? "REPORT_ERROR" : "REPORT_PENDING", [`Run \`${BIN} report-status ${pos[0]}\``]);
      return { report_request_id: pos[0], ...(await rowsView(s.ReportDownloadUrl, ctx, flags, ["report-download", ...args], `in report ${pos[0]}`)) };
    });
  };

  const apiSpec = {
    summary: "Call any read-only REST v13 operation (escape hatch)",
    pos: ["service", "path"],
    flags: { body: { desc: "JSON request body", def: "{}" }, "account-id": { desc: "CustomerAccountId header" }, "customer-id": { desc: "CustomerId header" } },
    examples: [`${BIN} api customer User/Query --body '{"UserId":null}'`, `${BIN} api campaign Campaigns/QueryByAccountId --account-id 987654321 --body '{"AccountId":"987654321","CampaignType":"Search"}'`],
  };
  commands.api = async (args) => {
    if (args.includes("--help")) return { ...commandHelp("api", apiSpec), services: Object.keys(BASE).join(", "), docs: "https://learn.microsoft.com/en-us/advertising/campaign-management-service/campaign-management-service-operations (REST URL on each page)" };
    const { flags, pos } = parse("api", apiSpec, args);
    const { pos: [service, path] } = splitPos("api", apiSpec, pos);
    if (!BASE[service]) throw usageError(`unknown service \`${service}\``, [`services: ${Object.keys(BASE).join(", ")}`]);
    assertReadOnly(path);
    let body;
    try {
      body = JSON.parse(flags.body);
    } catch {
      throw usageError("--body is not valid JSON", [`got \`${flags.body}\``]);
    }
    return withApi(ctx, flags, async (api) => {
      const d = await api(service, path, body, { accountId: flags["account-id"], customerId: flags["customer-id"] });
      const out = truncate(flags.fields ? pick(d, flags.fields) : d, flags.full);
      if (d.__partial) out.partial_errors = d.__partial;
      return out;
    });
  };

  commands.auth = (args) => authCommand(args, ctx);

  // Shadows axi-sdk-js's own update, which installs whatever npm has under this name; this CLI is not published there.
  commands.update = () => ({ update: "from the repository, not npm", steps: ["In your clone of martech-ai-skills-and-tools: `git pull`", `Then in CLI/${BIN}: \`npm install\``] });
  await runAxiCli({
    description: "Read-only Microsoft Advertising (Bing Ads) API v13 for agents: accounts, campaigns, keywords, audiences, conversion tracking, reports",
    version: VERSION,
    argv,
    stdout,
    topLevelHelp: TOP_HELP,
    home: () => home(ctx),
    commands,
  });
}
