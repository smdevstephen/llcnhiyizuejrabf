import { parseGithubUrl } from "./github.js";
import {
  addContact,
  extractContactsFromText,
  summarizeContacts,
} from "./contacts.js";
import { noopProgress } from "./progress.js";

const PUBLIC_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const TWITTER_HOSTS = new Set(["twitter.com", "x.com", "mobile.twitter.com"]);
const FACEBOOK_HOSTS = new Set([
  "facebook.com",
  "m.facebook.com",
  "mbasic.facebook.com",
  "web.facebook.com",
  "fb.com",
]);

const RESERVED_TWITTER = new Set([
  "home",
  "explore",
  "search",
  "settings",
  "i",
  "intent",
  "share",
  "compose",
  "messages",
  "notifications",
  "login",
  "signup",
  "tos",
  "privacy",
  "about",
  "hashtag",
  "topics",
  "jobs",
]);

const RESERVED_FACEBOOK = new Set([
  "login",
  "sharer",
  "share",
  "share.php",
  "watch",
  "groups",
  "events",
  "marketplace",
  "stories",
  "reel",
  "reels",
  "photo",
  "photo.php",
  "photos",
  "pages",
  "help",
  "privacy",
  "policies",
  "settings",
  "messages",
  "friends",
  "gaming",
  "bookmarks",
  "profile.php",
  "people",
  "hashtag",
  "dialog",
  "recover",
  "checkpoint",
  "ajax",
]);

const NOISE_EMAIL_DOMAINS = new Set([
  "facebook.com",
  "fb.com",
  "meta.com",
  "facebookmail.com",
  "x.com",
  "twitter.com",
]);

function hostOf(url) {
  return url.hostname.toLowerCase().replace(/^www\./, "");
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });
}

export function isSocialTarget(parsed) {
  return parsed?.platform === "twitter" || parsed?.platform === "facebook";
}

export function describeTarget(parsed) {
  if (isSocialTarget(parsed)) return parsed.profileUrl;
  return parsed.repo ? `${parsed.owner}/${parsed.repo}` : parsed.owner;
}

function parseTwitterUrl(url) {
  const segments = url.pathname.split("/").filter(Boolean);
  if (!segments.length) {
    return { error: "Could not find an X/Twitter username in this URL" };
  }
  const handle = decodeURIComponent(segments[0]).replace(/^@/, "");
  if (
    !/^[A-Za-z0-9_]{1,15}$/.test(handle) ||
    RESERVED_TWITTER.has(handle.toLowerCase())
  ) {
    return { error: "Could not find an X/Twitter username in this URL" };
  }
  return {
    platform: "twitter",
    owner: handle,
    repo: null,
    profileUrl: `https://x.com/${handle}`,
  };
}

function parseFacebookUrl(url) {
  const idParam = url.searchParams.get("id");
  if (/profile\.php$/i.test(url.pathname) || url.pathname.includes("profile.php")) {
    if (!idParam || !/^\d+$/.test(idParam)) {
      return { error: "Could not find a Facebook profile id in this URL" };
    }
    return {
      platform: "facebook",
      owner: idParam,
      repo: null,
      profileUrl: `https://www.facebook.com/profile.php?id=${idParam}`,
    };
  }

  const segments = url.pathname.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (!segments.length) {
    return { error: "Could not find a Facebook profile in this URL" };
  }

  if (segments[0].toLowerCase() === "people" && /^\d+$/.test(segments[2] ?? "")) {
    return {
      platform: "facebook",
      owner: segments[2],
      repo: null,
      profileUrl: `https://www.facebook.com/profile.php?id=${segments[2]}`,
    };
  }

  if (segments[0].toLowerCase() === "pages" && /^\d+$/.test(segments[2] ?? "")) {
    return {
      platform: "facebook",
      owner: segments[2],
      repo: null,
      profileUrl: `https://www.facebook.com/${segments[2]}`,
    };
  }

  const handle = segments[0].replace(/^@/, "");
  if (
    RESERVED_FACEBOOK.has(handle.toLowerCase()) ||
    !/^[A-Za-z0-9.\-]{2,}$/.test(handle)
  ) {
    return { error: "Could not find a Facebook profile in this URL" };
  }

  return {
    platform: "facebook",
    owner: handle,
    repo: null,
    profileUrl: `https://www.facebook.com/${handle}`,
  };
}

export function parseSocialUrl(input) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return null;

  let url;
  try {
    url = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
  } catch {
    return null;
  }

  const host = hostOf(url);
  if (TWITTER_HOSTS.has(host)) return parseTwitterUrl(url);
  if (FACEBOOK_HOSTS.has(host)) return parseFacebookUrl(url);
  return null;
}

function friendlyGithubError(error) {
  if (error === "URL must be a github.com link") {
    return "URL must be a GitHub, X/Twitter, or Facebook profile link";
  }
  return error;
}

export function parseLookupList(input) {
  const raw = Array.isArray(input)
    ? input
    : String(input ?? "")
        .split(/[\n,;]+/)
        .map((part) => part.trim())
        .filter(Boolean);

  const parsed = [];
  const parseErrors = [];
  const seen = new Set();

  for (const part of raw) {
    const social = parseSocialUrl(part);
    const item = social ?? parseGithubUrl(part);
    if (!item || item.error) {
      parseErrors.push({
        input: part,
        error: friendlyGithubError(item?.error ?? "Invalid URL"),
      });
      continue;
    }
    const key = isSocialTarget(item)
      ? `${item.platform}:${item.owner.toLowerCase()}`
      : item.repo
        ? `github:${item.owner}/${item.repo}`.toLowerCase()
        : `github-user:${item.owner.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ ...item, input: part });
  }

  return { parsed, parseErrors };
}

function metaContent(html, key) {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const needle = key.toLowerCase();
  for (const tag of tags) {
    const name = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    if (name !== needle) continue;
    const content = /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (content) return decodeEntities(content).trim();
  }
  return "";
}

function looksLikeLoginWall(html, finalUrl) {
  if (/\/login|checkpoint|signin/i.test(finalUrl ?? "")) return true;
  const title = /<title>([^<]{0,240})<\/title>/i.exec(html)?.[1] ?? "";
  return /log in|sign up|log into facebook|sign in to x|login •/i.test(title);
}

function isNoiseEmail(email) {
  const domain = String(email).split("@")[1]?.toLowerCase() ?? "";
  return NOISE_EMAIL_DOMAINS.has(domain);
}

function emailsFromHtml(html) {
  const found = new Set();
  for (const match of html.matchAll(/mailto:([^"'?\s>]+)/gi)) {
    try {
      found.add(decodeURIComponent(match[1]));
    } catch {
      found.add(match[1]);
    }
  }
  for (const match of html.matchAll(
    /(?:e-?mail|contact)\W{0,40}([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi
  )) {
    found.add(match[1]);
  }
  return [...found].filter((email) => !isNoiseEmail(email));
}

function usefulLinks(html) {
  const links = [];
  const seen = new Set();
  for (const match of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    let href = decodeEntities(match[1]).trim();
    if (!/^https?:\/\//i.test(href)) continue;
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    const redirectHost = hostOf(parsed);
    if (
      redirectHost === "l.facebook.com" ||
      redirectHost === "lm.facebook.com" ||
      parsed.pathname === "/l.php"
    ) {
      const target = parsed.searchParams.get("u");
      if (!target) continue;
      try {
        parsed = new URL(target);
        href = parsed.toString();
      } catch {
        continue;
      }
    }
    const host = hostOf(parsed);
    if (
      host.endsWith("facebook.com") ||
      host.endsWith("fb.com") ||
      host.endsWith("fbcdn.net") ||
      host.endsWith("facebook.net") ||
      host.endsWith("fbsbx.com") ||
      host === "twitter.com" ||
      host === "x.com" ||
      host === "t.co" ||
      host.endsWith("schema.org") ||
      host.endsWith("w3.org") ||
      host.endsWith("googleapis.com") ||
      host.endsWith("gstatic.com")
    ) {
      continue;
    }
    const normalized = parsed.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    links.push(normalized);
    if (links.length >= 30) break;
  }
  return links;
}

async function fetchPublic(url, accept = PUBLIC_HEADERS.Accept) {
  const res = await fetch(url, {
    headers: { ...PUBLIC_HEADERS, Accept: accept },
    redirect: "follow",
    signal: AbortSignal.timeout(12000),
  });
  const text = (await res.text()).slice(0, 1_000_000);
  return { status: res.status, url: res.url, text };
}

async function expandShortLink(url) {
  if (!url || !/https?:\/\/t\.co\//i.test(url)) return url;
  try {
    const res = await fetch(url, {
      headers: PUBLIC_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    return res.url || url;
  } catch {
    return url;
  }
}

async function expandShortLinksInText(text) {
  if (!text || !/https?:\/\/t\.co\//i.test(text)) return text ?? "";
  const links = [...new Set(text.match(/https?:\/\/t\.co\/[A-Za-z0-9]+/gi) ?? [])].slice(0, 5);
  let expanded = text;
  for (const link of links) {
    const target = await expandShortLink(link);
    if (target && target !== link) expanded = expanded.split(link).join(target);
  }
  return expanded;
}

function userFromTwitterJson(body) {
  const user = body?.user ?? body;
  if (!user || typeof user !== "object") return null;
  if (!user.screen_name && !user.screenName && !user.description && !user.name) return null;
  const website = user.website?.url || user.website?.display_url || "";
  return {
    name: user.name || null,
    handle: user.screen_name || user.screenName || null,
    bio: user.description || "",
    location: user.location || "",
    website: typeof website === "string" ? website : "",
    avatarUrl: user.avatar_url || user.avatarUrl || user.profile_image_url || null,
    protected: Boolean(user.protected),
  };
}

async function fetchTwitterProfile(parsed) {
  const endpoints = [
    `https://api.fxtwitter.com/${encodeURIComponent(parsed.owner)}`,
    `https://api.vxtwitter.com/${encodeURIComponent(parsed.owner)}`,
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetchPublic(endpoint, "application/json");
      if (res.status === 404) return { notFound: true };
      let body;
      try {
        body = JSON.parse(res.text);
      } catch {
        continue;
      }
      if (body?.code === 404) return { notFound: true };
      const user = userFromTwitterJson(body);
      if (!user) continue;
      user.bio = await expandShortLinksInText(user.bio);
      user.website = await expandShortLink(user.website);
      user.source = "public_profile";
      return user;
    } catch {
      /* try the next public source */
    }
  }

  try {
    const page = await fetchPublic(parsed.profileUrl);
    if (page.status === 404) return { notFound: true };
    const bio = metaContent(page.text, "og:description") || metaContent(page.text, "description");
    return {
      name: (metaContent(page.text, "og:title") || parsed.owner).replace(/ \(.*\)$/, ""),
      handle: parsed.owner,
      bio: looksLikeLoginWall(page.text, page.url) ? "" : bio,
      location: "",
      website: "",
      avatarUrl: metaContent(page.text, "og:image") || null,
      protected: false,
      limited: looksLikeLoginWall(page.text, page.url) || !bio,
      source: "public_page",
    };
  } catch {
    return { limited: true, handle: parsed.owner, bio: "", website: "", location: "" };
  }
}

async function fetchFacebookProfile(parsed) {
  const aboutUrl = parsed.profileUrl.includes("profile.php")
    ? `${parsed.profileUrl}&sk=about`
    : `${parsed.profileUrl.replace(/\/$/, "")}/about`;
  const pages = [parsed.profileUrl, aboutUrl, aboutUrl.replace("www.facebook.com", "mbasic.facebook.com")];
  const collected = {
    name: null,
    handle: parsed.owner,
    bio: "",
    location: "",
    website: "",
    avatarUrl: null,
    links: [],
    emails: [],
    limited: true,
  };

  let sawPage = false;
  for (const pageUrl of pages) {
    let page;
    try {
      page = await fetchPublic(pageUrl);
    } catch {
      continue;
    }
    if (page.status === 404) {
      if (!sawPage) return { notFound: true };
      continue;
    }
    sawPage = true;
    const loginWall = looksLikeLoginWall(page.text, page.url);
    const title = metaContent(page.text, "og:title");
    if (title && !collected.name) {
      collected.name = title.replace(/\s*[|•-]\s*Facebook.*/i, "").trim() || null;
    }
    if (!collected.avatarUrl) {
      const image = metaContent(page.text, "og:image");
      if (image && !/rsrc\.php|static\.xx\.fbcdn/i.test(image)) collected.avatarUrl = image;
    }
    if (!loginWall) {
      const description =
        metaContent(page.text, "og:description") || metaContent(page.text, "description");
      if (description && description.length > collected.bio.length) collected.bio = description;
      collected.links.push(...usefulLinks(page.text));
      collected.emails.push(...emailsFromHtml(page.text));
      collected.limited = false;
    }
  }

  if (!sawPage) {
    return { unavailable: true, handle: parsed.owner, bio: "", links: [], emails: [] };
  }

  collected.links = [...new Set(collected.links)];
  collected.emails = [...new Set(collected.emails)];
  return collected;
}

function alreadyListed(contacts, value) {
  const needle = String(value).trim().toLowerCase();
  return contacts.some(
    (contact) =>
      contact.value.toLowerCase() === needle || contact.href?.toLowerCase() === needle
  );
}

function addPublicFields(parsed, fetched, contacts, seen) {
  addContact(contacts, seen, {
    type: parsed.platform,
    value: parsed.profileUrl,
    source: "profile",
  });

  const blobs = [
    ["profile_bio", fetched.bio],
    ["profile_location", fetched.location],
    ["profile_website", fetched.website],
  ];
  for (const [source, text] of blobs) {
    if (!text) continue;
    extractContactsFromText(String(text), source, contacts, seen);
  }

  if (fetched.website && /^https?:\/\//i.test(fetched.website)) {
    if (!alreadyListed(contacts, fetched.website)) {
      addContact(contacts, seen, {
        type: "website",
        value: fetched.website,
        source: "profile_website",
      });
    }
  }

  for (const link of fetched.links ?? []) {
    extractContactsFromText(link, "profile_link", contacts, seen);
    if (!alreadyListed(contacts, link)) {
      addContact(contacts, seen, { type: "website", value: link, source: "profile_link" });
    }
  }

  for (const email of fetched.emails ?? []) {
    if (isNoiseEmail(email)) continue;
    addContact(contacts, seen, { type: "email", value: email, source: "profile_about" });
  }
}

function socialNote(parsed, fetched, contactCount) {
  const label = parsed.platform === "twitter" ? "X" : "Facebook";
  if (fetched.protected) {
    return `@${fetched.handle || parsed.owner} is a protected ${label} account. Only the public profile link is available.`;
  }
  if (fetched.unavailable) {
    return `${label} did not respond with a public page from this network. The profile link is kept. Private data is not requested.`;
  }
  if (fetched.limited || contactCount <= 1) {
    return `${label} did not show a public bio, website, or other contacts for this account to a logged-out visitor. Private details are not requested.`;
  }
  return `Read the public ${label} profile only: bio, website, and contact links visible without signing in.`;
}

export async function lookupSocialProfile(parsed, onProgress = noopProgress) {
  const label = parsed.platform === "twitter" ? "X" : "Facebook";
  onProgress({
    event: "progress",
    stage: "profile",
    message: `Loading public ${label} profile @${parsed.owner}…`,
  });

  const fetched =
    parsed.platform === "twitter"
      ? await fetchTwitterProfile(parsed)
      : await fetchFacebookProfile(parsed);

  if (fetched.notFound) {
    return {
      error: `No public ${label} account found for ${parsed.profileUrl}`,
      status: 404,
    };
  }

  const contacts = [];
  const seen = new Set();
  addPublicFields(parsed, fetched, contacts, seen);

  const kept = contacts.filter(
    (contact) => contact.type !== "email" || !isNoiseEmail(contact.value)
  );
  const summary = summarizeContacts(kept);

  return {
    owner: fetched.handle || parsed.owner,
    name: fetched.name || null,
    profileUrl: parsed.profileUrl,
    avatarUrl: fetched.avatarUrl || null,
    bio: fetched.bio || null,
    platform: parsed.platform,
    accountType: parsed.platform,
    ...summary,
    reposScanned: 0,
    emails: kept.filter((contact) => contact.type === "email").map((contact) => contact.value),
    sources: kept.map((contact) => ({
      type: contact.type,
      value: contact.value,
      source: contact.source,
    })),
    note: socialNote(parsed, fetched, summary.contactCount),
  };
}

function personRow(profile) {
  return {
    login: profile.owner,
    name: profile.name,
    profileUrl: profile.profileUrl,
    avatarUrl: profile.avatarUrl,
    bio: profile.bio,
    platform: profile.platform,
    discoveredVia: profile.platform,
    contacts: profile.contacts,
    contactCount: profile.contactCount,
    contactTypes: profile.contactTypes,
    reposScanned: 0,
  };
}

export async function lookupSocialProfiles(parsedList, onProgress = noopProgress) {
  const contributors = [];
  const errors = [];
  const total = parsedList.length;

  for (let i = 0; i < parsedList.length; i++) {
    const item = parsedList[i];
    onProgress({
      event: "progress",
      stage: "profile",
      message: `Profile ${i + 1}/${total}: ${item.profileUrl}`,
      current: i,
      total,
    });

    const profile = await lookupSocialProfile(item, onProgress);
    if (profile.error) {
      errors.push({ login: item.owner, error: profile.error });
      const row = {
        login: item.owner,
        profileUrl: item.profileUrl,
        platform: item.platform,
        error: profile.error,
        contacts: [],
        contactCount: 0,
      };
      contributors.push(row);
      onProgress({ event: "contributor", contributor: row });
      continue;
    }

    const row = personRow(profile);
    contributors.push(row);
    onProgress({ event: "contributor", contributor: row });
    onProgress({
      event: "progress",
      stage: "profile",
      message: `@${profile.owner}: ${profile.contactCount} contact(s)`,
      current: i + 1,
      total,
    });
  }

  const contacts = [];
  const seen = new Set();
  for (const person of contributors) {
    for (const contact of person.contacts ?? []) {
      const key = `${person.login}:${contact.type}:${contact.value.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      contacts.push({ ...contact, contributor: person.login });
    }
  }

  const types = [...new Set(contacts.map((contact) => contact.type))].sort();
  return {
    mode: "contributors",
    social: true,
    profiles: parsedList.map((item) => ({
      url: item.profileUrl,
      label: `@${item.owner}`,
      platform: item.platform,
    })),
    repository: parsedList.map((item) => item.profileUrl).join(", "),
    contributorCount: contributors.length,
    contributorsScanned: contributors.length,
    contributorsWithContacts: contributors.filter((person) => person.contactCount > 0).length,
    contributors,
    contacts,
    contactCount: contacts.length,
    contactTypes: types,
    contactTypesFound: types.length,
    contributorErrors: errors.length ? errors : null,
    note: "Scanned public Facebook and X profiles. Only the bio, website, and contact links shown without signing in are included.",
  };
}
