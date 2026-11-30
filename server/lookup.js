import { contributorLimitsFromEnv, lookupRepoContributors } from "./contributorScan.js";
import { githubFetch, lookupOwnerContacts } from "./github.js";
import { runLookupBatch } from "./multiLookup.js";
import { noopProgress } from "./progress.js";
import {
  isSocialTarget,
  lookupSocialProfile,
  lookupSocialProfiles,
} from "./social.js";

function singleOwnerAsPeople(result) {
  if (!result || result.error || result.mode === "contributors") return result;
  const contacts = (result.contacts ?? []).map((contact) => ({
    ...contact,
    contributor: result.owner,
  }));
  return {
    mode: "contributors",
    social: Boolean(result.platform),
    repository: result.profileUrl,
    profiles: result.profileUrl
      ? [{ url: result.profileUrl, label: `@${result.owner}`, platform: result.platform ?? "github" }]
      : [],
    contributorCount: 1,
    contributorsScanned: 1,
    contributorsWithContacts: result.contactCount > 0 ? 1 : 0,
    contributors: [
      {
        login: result.owner,
        name: result.name,
        profileUrl: result.profileUrl,
        avatarUrl: result.avatarUrl,
        bio: result.bio,
        platform: result.platform,
        contacts: result.contacts ?? [],
        contactCount: result.contactCount ?? 0,
      },
    ],
    contacts,
    contactCount: contacts.length,
    contactTypes: result.contactTypes ?? [],
    contactTypesFound: result.contactTypesFound ?? 0,
    note: result.note,
  };
}

function mergePeople(base, extra) {
  if (!extra || extra.error) return base;
  if (!base || base.error) return extra.contactCount ? extra : base;
  const people = singleOwnerAsPeople(base);
  const incoming = singleOwnerAsPeople(extra);
  const contributors = [...(people.contributors ?? [])];
  const contacts = [...(people.contacts ?? [])];
  const seen = new Set(
    contacts.map((contact) => `${contact.contributor}:${contact.type}:${contact.value}`)
  );

  for (const person of incoming.contributors ?? []) {
    const loginTaken = contributors.some((row) => row.login === person.login);
    const row = loginTaken ? { ...person, login: `${person.login}@${person.platform || "profile"}` } : person;
    contributors.push(row);
    for (const contact of row.contacts ?? []) {
      const key = `${row.login}:${contact.type}:${contact.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      contacts.push({ ...contact, contributor: row.login });
    }
  }

  const profiles = [...(people.profiles ?? []), ...(incoming.profiles ?? [])];
  const socialProfiles = profiles.filter(
    (profile) => profile.platform === "twitter" || profile.platform === "facebook"
  );
  return {
    ...people,
    multiRepo: base.multiRepo,
    repositories: base.repositories,
    repository: base.mode === "contributors" ? base.repository : people.repository,
    social: Boolean(people.social && incoming.social),
    profiles: people.social && incoming.social ? profiles : people.profiles,
    socialProfiles: socialProfiles.length ? socialProfiles : null,
    contributors,
    contacts,
    contributorCount: contributors.length,
    contributorsScanned: contributors.length,
    contributorsWithContacts: contributors.filter((person) => person.contactCount > 0).length,
    contactCount: contacts.length,
    contactTypes: [...new Set(contacts.map((contact) => contact.type))].sort(),
    contactTypesFound: new Set(contacts.map((contact) => contact.type)).size,
    note: [people.note, incoming.note].filter(Boolean).join(" "),
  };
}

export async function runLookup(parsed, token, onProgress = noopProgress) {
  if (isSocialTarget(parsed)) {
    onProgress({
      event: "progress",
      stage: "start",
      message: `Public ${parsed.platform === "twitter" ? "X" : "Facebook"} scan for @${parsed.owner}`,
    });
    return lookupSocialProfile(parsed, onProgress);
  }

  if (parsed.repo) {
    onProgress({
      event: "progress",
      stage: "start",
      message: `Contributor scan for ${parsed.owner}/${parsed.repo}`,
    });
    return lookupRepoContributors(
      githubFetch,
      lookupOwnerContacts,
      parsed.owner,
      parsed.repo,
      token,
      contributorLimitsFromEnv(),
      onProgress
    );
  }

  onProgress({
    event: "progress",
    stage: "start",
    message: `Contact scan for @${parsed.owner}`,
  });
  return lookupOwnerContacts(parsed.owner, token, { onProgress });
}

export async function runLookups(parsedList, token, onProgress = noopProgress) {
  if (parsedList.length === 1) {
    const single = parsedList[0];
    const result = await runLookup(single, token, onProgress);
    return { result, parsed: parsedList };
  }

  const social = parsedList.filter((item) => isSocialTarget(item));
  const github = parsedList.filter((item) => !isSocialTarget(item));

  if (!github.length) {
    const result = await lookupSocialProfiles(social, onProgress);
    return { result, parsed: parsedList };
  }

  const githubResult = await runLookupBatch(github, token, onProgress);
  if (!social.length) return { result: githubResult, parsed: parsedList };

  const socialResult = await lookupSocialProfiles(social, onProgress);
  return { result: mergePeople(githubResult, socialResult), parsed: parsedList };
}