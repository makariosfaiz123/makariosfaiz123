// Reads GitHub data for the profile cards and saves it to profile/data/github.json.
// It sees whatever the token sees: the Action's default token reads public data only, a PROFILE_TOKEN also reads private repos.
// With no GITHUB_TOKEN it prints a message and exits without an error.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('No GITHUB_TOKEN set, skipping fetch. The cards will use sample data.');
  process.exit(0);
}

const config = JSON.parse(await readFile(join(here, 'config.json'), 'utf8'));
const login = config.username;

async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-cards' },
    body: JSON.stringify({ query, variables })
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

const profile = await gql(
  `query($login:String!){
    user(login:$login){
      createdAt
      followers{totalCount}
      pullRequests{totalCount}
      issues{totalCount}
      repositories(ownerAffiliations:OWNER,isFork:false,first:100,orderBy:{field:PUSHED_AT,direction:DESC}){
        totalCount
        nodes{ nameWithOwner pushedAt stargazerCount languages(first:10,orderBy:{field:SIZE,direction:DESC}){edges{size node{name}}} }
      }
      contributionsCollection{
        contributionCalendar{ totalContributions weeks{contributionDays{date contributionCount}} }
      }
    }
  }`,
  { login }
).then((d) => d.user);

// all-time commits: one query per calendar year since the account was created
const startYear = new Date(profile.createdAt).getUTCFullYear();
const nowYear = new Date().getUTCFullYear();
let commits = 0;
for (let y = startYear; y <= nowYear; y++) {
  const d = await gql(
    `query($login:String!,$from:DateTime!,$to:DateTime!){
      user(login:$login){ contributionsCollection(from:$from,to:$to){ totalCommitContributions } }
    }`,
    { login, from: `${y}-01-01T00:00:00Z`, to: `${y}-12-31T23:59:59Z` }
  );
  const c = d.user.contributionsCollection;
  commits += c.totalCommitContributions;
}

const bytes = new Map();
let stars = 0;
for (const r of profile.repositories.nodes) {
  stars += r.stargazerCount;
  for (const e of r.languages.edges) bytes.set(e.node.name, (bytes.get(e.node.name) || 0) + e.size);
}
const languages = [...bytes.entries()].map(([name, size]) => ({ name, size })).sort((a, b) => b.size - a.size);

const days = profile.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
  w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount }))
);

// when do I commit? Count my commits from the last 12 months by weekday x hour in my timezone.
// Only the default branch of each repo is read, which is also how GitHub counts contributions.
const tz = config.timezone || 'UTC';
const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const hours = Array.from({ length: 7 }, () => Array(24).fill(0));
const since = new Date(Date.now() - 365 * 86400000).toISOString();
let counted = 0;
for (const r of profile.repositories.nodes) {
  if (r.pushedAt < since) continue;
  for (let page = 1; page <= 3; page++) {
    const res = await fetch(
      `https://api.github.com/repos/${r.nameWithOwner}/commits?author=${login}&since=${since}&per_page=100&page=${page}`,
      { headers: { Authorization: `bearer ${token}`, 'User-Agent': 'profile-cards', Accept: 'application/vnd.github+json' } }
    );
    if (!res.ok) break; // empty repo (409), no access (404/403): skip it
    const list = await res.json();
    for (const c of list) {
      const parts = Object.fromEntries(fmt.formatToParts(new Date(c.commit.author.date)).map((p) => [p.type, p.value]));
      hours[DOW[parts.weekday]][Number(parts.hour)]++;
      counted++;
    }
    if (list.length < 100) break;
  }
}

const data = {
  login,
  timezone: tz,
  hours,
  hoursCounted: counted,
  generatedAt: new Date().toISOString(),
  followers: profile.followers.totalCount,
  repos: profile.repositories.totalCount,
  stars,
  commits,
  prs: profile.pullRequests.totalCount,
  issues: profile.issues.totalCount,
  totalContributions: profile.contributionsCollection.contributionCalendar.totalContributions,
  languages,
  days
};

const out = process.env.DATA_PATH || join(here, 'data', 'github.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(data));
console.log(`Saved data for ${login}: ${commits} commits, ${data.prs} PRs, ${stars} stars, ${days.length} days, ${counted} commits timed.`);
