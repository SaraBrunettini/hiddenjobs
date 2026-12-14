#!/usr/bin/env node
/**
 * Reads every company's job feed and writes jobs.json for the site.
 * Runs once a day in GitHub Actions. No API keys, no accounts, no cost.
 *
 * Local:  node fetch-jobs.js
 */

const fs = require('fs');

/* Companies publish these feeds openly so their careers page can display
   them. We read the same feed their own website does. */
/* Pay, where a company chooses to publish it. Greenhouse and Ashby both hold
   it back unless the request asks for it, and roughly one role in six carries
   a figure - so this is a line the card shows when it can and leaves out when
   it cannot, never an empty "Salary: not specified". */
const CURRENCY = {
  GBP: '\u00a3', EUR: '\u20ac', USD: '$', CHF: 'CHF ', PLN: 'PLN ', SEK: 'SEK ',
  NOK: 'NOK ', DKK: 'DKK ', CZK: 'CZK ', HUF: 'HUF ', RON: 'RON ', BGN: 'BGN ',
  UAH: 'UAH ', TRY: 'TRY ',
};
const PER = { MONTH: ' a month', WEEK: ' a week', DAY: ' a day', HOUR: ' an hour' };

const amount = (v) => {
  const n = Number(v);
  if (!(n > 0)) return null;
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return (Number.isInteger(k) ? k : k.toFixed(1).replace(/[.]0$/, '')) + 'K';
};

/* Takes { min, max, currency, interval } and returns \u00a365K \u2013 \u00a372K. */
function salary(pay) {
  if (!pay) return null;
  const lo = amount(pay.min), hi = amount(pay.max);
  if (!lo && !hi) return null;
  const sym = CURRENCY[pay.currency] || (pay.currency ? pay.currency + ' ' : '');
  const per = PER[pay.interval] || '';
  return lo && hi && lo !== hi
    ? sym + lo + ' \u2013 ' + sym + hi + per
    : sym + (lo || hi) + per;
}

/* Each board states pay in its own shape. */
const ghPay = (ranges) => {
  const r = (ranges || []).find((x) => x && (x.min_cents || x.max_cents));
  return r && { min: r.min_cents / 100, max: r.max_cents / 100,
    currency: r.currency_type, interval: /hour/i.test(r.title || '') ? 'HOUR' : 'YEAR' };
};

const leverPay = (r) => {
  if (!r || !(r.min || r.max)) return null;
  const i = String(r.interval || '');
  return { min: r.min, max: r.max, currency: r.currency,
    interval: /hour/i.test(i) ? 'HOUR' : /month/i.test(i) ? 'MONTH'
            : /week/i.test(i) ? 'WEEK' : /day/i.test(i) ? 'DAY' : 'YEAR' };
};

const ashbyPay = (c) => {
  const parts = [].concat(
    (c && c.summaryComponents) || [],
    (((c && c.compensationTiers) || [])[0] || {}).components || []);
  const p = parts.find((x) =>
    x && x.compensationType === 'Salary' && (x.minValue || x.maxValue));
  return p && { min: p.minValue, max: p.maxValue, currency: p.currencyCode,
    interval: String(p.interval || '').trim().split(' ').pop() };
};

const ISO = {
  GB: 'United Kingdom', UK: 'United Kingdom', IE: 'Ireland', DE: 'Germany',
  FR: 'France', NL: 'Netherlands', BE: 'Belgium', ES: 'Spain', PT: 'Portugal',
  IT: 'Italy', PL: 'Poland', DK: 'Denmark', SE: 'Sweden', NO: 'Norway',
  FI: 'Finland', CH: 'Switzerland', AT: 'Austria', CZ: 'Czechia', HU: 'Hungary',
  RO: 'Romania', BG: 'Bulgaria', RS: 'Serbia', HR: 'Croatia', GR: 'Greece',
  LT: 'Lithuania', LV: 'Latvia', EE: 'Estonia', UA: 'Ukraine', LU: 'Luxembourg',
  IS: 'Iceland', SI: 'Slovenia', SK: 'Slovakia', MT: 'Malta', CY: 'Cyprus',
  TR: 'Turkey', US: 'United States', CA: 'Canada', IN: 'India', SG: 'Singapore',
};

const ATS = {
  greenhouse: {
    url: s => `https://boards-api.greenhouse.io/v1/boards/${s}/jobs?pay_transparency=true`,
    rows: d => (d.jobs || []).map(j => ({
      title: j.title,
      location: j.location && j.location.name,
      url: j.absolute_url,
      posted: j.first_published || j.updated_at,
      pay: ghPay(j.pay_input_ranges),
    })),
  },
  lever: {
    url: s => `https://api.lever.co/v0/postings/${s}?mode=json`,
    rows: d => (Array.isArray(d) ? d : []).map(j => ({
      title: j.text,
      location: j.categories && j.categories.location,
      url: j.hostedUrl,
      posted: j.createdAt && new Date(j.createdAt).toISOString(),
      type: j.categories && j.categories.commitment,
      work: j.workplaceType,
      pay: leverPay(j.salaryRange),
    })),
  },
  /* Recruitee localises the country name - "Nederland", "Zweden" - so the
     ISO code is the only reliable read. */
  recruitee: {
    url: s => `https://${s}.recruitee.com/api/offers/`,
    rows: d => (d.offers || []).map(j => ({
      title: j.title,
      location: [j.city, ISO[j.country_code] || j.country].filter(Boolean).join(', '),
      url: j.careers_url || j.careers_apply_url,
      posted: j.published_at && String(j.published_at).replace(' UTC', 'Z').replace(' ', 'T'),
      type: j.employment_type_code,
      work: j.remote ? 'remote' : j.hybrid ? 'hybrid' : '',
      pay: j.salary && { min: j.salary.min, max: j.salary.max,
        currency: j.salary.currency, interval: String(j.salary.period || '').toUpperCase() },
    })),
  },
  ashby: {
    url: s => `https://api.ashbyhq.com/posting-api/job-board/${s}?includeCompensation=true`,
    rows: d => (d.jobs || []).map(j => ({
      title: j.title,
      location: j.location,
      url: j.jobUrl || j.applyUrl,
      posted: j.publishedAt,
      type: j.employmentType,
      work: j.isRemote ? 'remote' : '',
      pay: ashbyPay(j.compensation),
    })),
  },
  /* Personio answers in XML, and any subdomain loads - an unknown one just
     serves Personio's own site - so only a real feed root counts. */
  personio: {
    url: s => `https://${s}.jobs.personio.de/xml?language=en`,
    format: 'xml',
    isFeed: d => /<workzag-jobs[\s>]/.test(d),
    rows: (d, s) => xmlItems(d, 'position').map(j => ({
      title: j.name,
      location: j.office,
      url: `https://${s}.jobs.personio.de/job/${j.id}`,
      posted: j.createdAt,
      type: j.schedule === 'part-time' ? 'parttime'
          : /intern|trainee/i.test(j.employmentType) ? 'intern'
          : /freelance|temporary/i.test(j.employmentType) ? 'contract' : j.schedule,
    })),
  },
  /* Workable has many dormant accounts under common names, so a guess has
     to have roles and carry the company's own name. */
  workable: {
    url: s => `https://apply.workable.com/api/v1/widget/accounts/${s}?details=false`,
    isFeed: d => (d.jobs || []).length > 0,
    owner: d => d.name,
    rows: d => (d.jobs || []).map(j => ({
      title: j.title,
      location: (j.locations && j.locations.length
        ? j.locations.map(l => [l.city, l.country].filter(Boolean).join(', ')).join('; ')
        : [j.city, j.country].filter(Boolean).join(', ')),
      url: j.url || j.shortlink || j.application_url,
      posted: j.published_on || j.created_at,
      type: j.employment_type,
      work: j.telecommuting ? 'remote' : '',
    })),
  },
  /* SmartRecruiters returns an empty list for any name at all, so an empty
     answer to a guess says nothing - only a board with roles on it, posted
     under the company's own name, counts. */
  smartrecruiters: {
    url: s => `https://api.smartrecruiters.com/v1/companies/${s}/postings?limit=100`,
    isFeed: d => (d.content || []).length > 0,
    owner: d => ((d.content || [])[0] || {}).company && d.content[0].company.name,
    rows: (d, s) => (d.content || []).map(j => ({
      title: j.name,
      location: j.location && (String(j.location.fullLocation || '').replace(/(\s*,)+\s*/g, ', ') ||
        [j.location.city, ISO[String(j.location.country || '').toUpperCase()] || j.location.country]
          .filter(Boolean).join(', ')),
      url: `https://jobs.smartrecruiters.com/${(j.company && j.company.identifier) || s}/${j.id}`,
      posted: j.releasedDate,
      type: j.typeOfEmployment && j.typeOfEmployment.label,
      work: j.location && (j.location.remote ? 'remote' : j.location.hybrid ? 'hybrid' : ''),
    })),
  },
  /* Teamtailor - much used in the Nordics, the UK and the Netherlands, by
     agencies and consumer brands - publishes an RSS feed. An unknown name
     answers 404, but common names are often someone else's board, so a
     guess must carry the company's own name. */
  teamtailor: {
    url: s => `https://${s}.teamtailor.com/jobs.rss`,
    format: 'xml',
    isFeed: d => /<rss[\s>]/.test(d) && /<channel>/.test(d),
    owner: d => xmlTag(d, 'title'),
    rows: d => xmlBlocks(d, 'item').map(j => ({
      title: xmlTag(j, 'title'),
      location: xmlBlocks(j, 'tt:location')
        .map(l => [xmlTag(l, 'tt:city') || xmlTag(l, 'tt:name'), xmlTag(l, 'tt:country')]
          .filter(Boolean).join(', '))
        .filter(Boolean).join('; '),
      url: xmlTag(j, 'link'),
      posted: xmlTag(j, 'pubDate') && new Date(xmlTag(j, 'pubDate')).toISOString(),
      work: xmlTag(j, 'remoteStatus') === 'fully' ? 'remote' : xmlTag(j, 'remoteStatus'),
    })),
  },
  /* Homerun - the hiring tool of many design studios - keeps an Atom feed
     per company on one host. An unknown name is redirected away. The date
     it gives is the role's last edit, the nearest thing to a posting date. */
  homerun: {
    url: s => `https://feed.homerun.co/${s}`,
    format: 'xml',
    isFeed: d => /<feed[\s>]/.test(d) && /w3\.org\/2005\/Atom/.test(d),
    owner: d => xmlTag(d, 'title'),
    rows: d => xmlBlocks(d, 'entry').map(j => ({
      title: xmlTag(j, 'title'),
      location: xmlTag(xmlBlocks(j, 'location')[0] || '', 'name'),
      url: (j.match(/<link\b[^>]*href="([^"]+)"/) || [])[1],
      posted: xmlTag(j, 'updated') && xmlTag(j, 'updated').replace(' ', 'T') + 'Z',
      type: xmlTag(xmlBlocks(j, 'type')[0] || '', 'name'),
      pay: homerunPay(xmlTag(j, 'salary_indication')),
    })),
  },
  /* Breezy - small agencies and studios. An unknown name answers 404, and
     every role carries the company's name, so a guess can be checked. */
  breezy: {
    url: s => `https://${s}.breezy.hr/json`,
    isFeed: d => Array.isArray(d) && d.length > 0,
    owner: d => d[0] && d[0].company && d[0].company.name,
    rows: d => (Array.isArray(d) ? d : []).map(j => ({
      title: j.name,
      location: ((j.locations && j.locations.length) ? j.locations : [j.location || {}])
        .map(l => [l.city, l.country && (ISO[l.country.id] || l.country.name)].filter(Boolean).join(', '))
        .filter(Boolean).join('; '),
      url: j.url,
      posted: j.published_date,
      type: j.type && j.type.name,
      work: j.location && j.location.is_remote ? 'remote' : '',
    })),
  },
  /* Pinpoint - UK companies. Its feed gives no posting date, only open
     roles, so a role is dated from when the board first saw it. */
  pinpoint: {
    url: s => `https://${s}.pinpointhq.com/postings.json`,
    isFeed: d => (d.data || []).length > 0,
    rows: d => (d.data || []).map(j => {
      const l = j.location || {};
      return {
        title: j.title,
        location: [...new Set([l.city, l.province].filter(Boolean))].join(', ') || l.name,
        url: j.url,
        posted: null,
        undated: true,
        closes: j.deadline_at,
        type: j.employment_type,
        work: j.workplace_type,
        pay: j.compensation_visible && { min: j.compensation_minimum, max: j.compensation_maximum,
          currency: j.compensation_currency,
          interval: String(j.compensation_frequency || 'year').toUpperCase().replace(/LY$/, '') },
      };
    }),
  },
  /* A company's own careers page, for those with no feed. Most careers sites
     describe each role in schema.org JobPosting markup so Google can list it;
     this reads that. Never guessed: the line in companies.txt gives the URL. */
  page: {
    pinnedOnly: true,
    load: s => readCareersPage(s),
  },
  /* Workday - the careers sites of big brands, agencies and in-house teams.
     The address has three parts (philips.wd3/jobs-and-careers), so it is
     never guessed: discover.js finds it, or the line in companies.txt says. */
  workday: {
    pinnedOnly: true,
    load: s => readWorkday(s),
  },
  /* A brand's own careers site, read from its sitemap - the list of pages
     every site keeps for search engines. Never guessed: the line gives the
     sitemap, or the site, whose robots.txt names the sitemap. */
  sitemap: {
    pinnedOnly: true,
    load: s => readSitemap(s),
  },
  /* Oracle Recruiting Cloud - ITV and other large employers. Like Workday
     it is searched for creative roles; the line names the server and site
     from the careers address: fa-euup-saasfaprod1.fa.ocs/CX_1. */
  oracle: {
    pinnedOnly: true,
    load: s => readOracle(s),
  },
  /* jobs.ac.uk - where UK universities, colleges and research bodies post
     their own vacancies. Each role is listed under the institution that
     posted it, not under jobs.ac.uk. The line names the categories to read. */
  jobsacuk: {
    pinnedOnly: true,
    load: s => readJobsAcUk(s),
  },
  /* UX Jobs (jobs.uxjobs.io) - the one job board the board lists from, at the
     owner's choice. Each role links straight to the company's own posting; roles at companies the board already reads directly
     are left to the company's own feed. Its robots.txt welcomes general
     readers on its pages; /api/ and /go/ are never touched. */
  uxjobs: {
    pinnedOnly: true,
    load: () => readUxJobs(),
  },
  /* UX Gigs (uxgigs.co) - a UK design job board, also at the owner's choice.
     Read from its sitemap and job pages (robots.txt allows these; /api/,
     /admin/, /auth/ and /@modal/ are never touched). Each role links to the
     company's own posting, taken from the page's Apply button. */
  uxgigs: {
    pinnedOnly: true,
    load: () => readUxGigs(),
  },
  /* Remote (remote.com) runs its own hiring site, apply.remote.com. Its public
     job list is read; the line is "Remote | apply.remote.com | remoteats". */
  remoteats: {
    pinnedOnly: true,
    load: () => readRemoteAts(),
  },
};

/* Recruiters and staffing agencies list other companies' roles; the board
   lists employers only. */
const AGENCY = /recruit|talent|staffing|headhunt|executive search|personalberatung|\b(aquent|vitamin t|robert half|hays|randstad|adecco|michael page|page group|major players|creative recruitment|gemini people|harnham|search consultancy|hunter & hunt|represent|cpl|amoria bond|jobgether|lemon\.io|toptal|mercor)\b/i;

/* Boards the run reads directly, filled in before any feed is read. */
const DIRECT_BOARDS = new Set();

async function readUxJobs() {
  const page = await getPage('https://jobs.uxjobs.io/');
  if (!page) return null;
  let jobs = [];
  for (const [, body] of page.html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    const t = body.trim();
    if (t.startsWith('[{"s":')) { try { jobs = JSON.parse(t); } catch {} }
  }
  return jobs.filter(j => {
    if (AGENCY.test(String(j.co || ''))) return false;
    const b = boardOn(String(j.u || ''));
    return !(b && DIRECT_BOARDS.has(`${b.ats}:${b.slug.toLowerCase()}`));
  }).map(j => {
    const where = ISO[String(j.c || '').toUpperCase()] || '';
    const city = String(j.ci || j.l || '').replace(/,\s*[A-Z]{2}$/, '');
    const remote = j.rm === 1 || j.rm === true;
    return {
      title: String(j.t || '').replace(new RegExp(`\\s*[-\u2013|@]\\s*${String(j.co || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'), ''),
      company: j.co,
      location: [remote && 'Remote', city && city !== where ? city.replace(new RegExp(`,?\\s*${where}$`, 'i'), '') : '', where]
        .filter(Boolean).join(', ') || 'Not stated',
      /* Straight to the company's own posting; UX Jobs' page only if there is none. */
      url: /^https?:\/\//.test(j.u || '') && !/uxjobs\.io/.test(j.u) ? j.u : `https://jobs.uxjobs.io/jobs/${j.s}/`,
      posted: j.p ? new Date(j.p).toISOString() : null,
      type: j.em,
      work: remote ? 'remote' : j.wp,
      salaryText: j.sal || null,
      via: 'UX Jobs',
    };
  }).filter(r => r.title && r.company);
}

async function readUxGigs() {
  const map = await getPage('https://uxgigs.co/sitemap.xml');
  if (!map) return null;
  const links = [...new Set([...map.html.matchAll(/<loc>(https:\/\/uxgigs\.co\/job\/[^<]+)<\/loc>/g)].map(m => m[1]))];
  const rows = await pool(links, 4, async link => {
    const page = await getPage(link);
    if (!page) return null;
    const p = jobPostings(page.html)[0];
    if (!p || !p.title) return null;
    const company = text((p.hiringOrganization || {}).name);
    if (!company || AGENCY.test(company)) return null;
    /* The Apply button's target: the company's own posting, minus UX Gigs' tracking. */
    const apply = [...page.html.matchAll(/href="(https?:\/\/[^"]+)"[^>]*>(?:(?!<\/a>)[\s\S])*?Apply now/gi)]
      .map(m => unXml(m[1])).find(u => !/uxgigs\.co|ux\.page/.test(u));
    if (!apply) return null;
    const url = apply.replace(/[?&]utm_[^&]*/g, '').replace(/^([^?]*)&/, '$1?');
    const b = boardOn(url);
    if (b && DIRECT_BOARDS.has(`${b.ats}:${b.slug.toLowerCase()}`)) return null;
    if (p.validThrough && new Date(p.validThrough) < new Date()) return null;
    return { ...postingRow(p, url), url, company };
  });
  return rows.filter(Boolean);
}

async function readRemoteAts() {
  try {
    const res = await fetch('https://apply.remote.com/api/public/jobs', {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; HiddenJobs)' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const { jobs = [] } = await res.json();
    return jobs.filter(j => j.status === 'open' && j.accepting_applications !== false).map(j => {
      const remote = /remote/i.test(j.workplace || '');
      /* "EMEA, NORAM" is open to Europe, so it is listed as Europe-wide. */
      const area = /emea|europe/i.test(j.location || '') ? 'EMEA' : j.location;
      return {
        title: j.title,
        location: [remote && 'Remote', area].filter(Boolean).join(', ') || 'Not stated',
        url: `https://apply.remote.com/jobs/${j.public_id}`,
        posted: j.opened_at,
        type: j.employment_type,
        work: remote ? 'remote' : j.workplace,
        salaryText: (j.pay && j.pay.range_text) || null,
      };
    });
  } catch { return null; }
}

const JAC = 'https://www.jobs.ac.uk';
const JAC_FACETS = {
  'creative-arts-and-design': 'academicDisciplineFacet',
  'media-and-communications': 'academicDisciplineFacet',
  'web-design-and-development': 'nonAcademicDisciplineFacet',
  'pr-marketing-sales-and-communication': 'nonAcademicDisciplineFacet',
};

async function readJobsAcUk(categories) {
  const links = new Set();
  let answered = false;
  for (const cat of String(categories).split(',').map(c => c.trim()).filter(Boolean)) {
    const facet = JAC_FACETS[cat] || 'academicDisciplineFacet';
    for (let start = 1; start < 1000; start += 25) {
      const page = await getPage(`${JAC}/search/?activeFacet=${facet}&sortOrder=1&pageSize=25` +
        `&startIndex=${start}&${facet}%5B0%5D=${encodeURIComponent(cat)}`);
      if (!page) break;
      answered = true;
      const found = [...new Set([...page.html.matchAll(/href="(\/job\/[^"#?]+)"/g)].map(m => m[1]))];
      if (!found.length) break;
      /* The address carries the title, so only creative-sounding roles are opened. */
      for (const path of found) {
        const w = pathWords(JAC + path);
        if (CREATIVE.test(w) && !NOT_CREATIVE.test(w)) links.add(JAC + path);
      }
    }
  }
  if (!answered) return null;
  const pages = await pool([...links], 4, getPage);
  return pages.filter(Boolean).flatMap(p => jobPostings(p.html).map(j => ({
    ...postingRow(j, p.url),
    company: j.hiringOrganization && text(j.hiringOrganization).trim(),
    closes: j.validThrough,
  })));
}

async function readOracle(slug) {
  const [server, site] = String(slug).split('/');
  if (!server || !site) return null;
  const host = `https://${server}.oraclecloud.com`;
  const hits = new Map();
  let answered = false;
  for (const term of WD_TERMS) {
    for (let offset = 0; offset < 100; offset += 25) {
      const finder = `findReqs;siteNumber=${site},limit=25,offset=${offset},keyword="${term}",sortBy=POSTING_DATES_DESC`;
      let d = null;
      try {
        const res = await fetch(`${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions` +
          `?onlyData=true&expand=requisitionList.secondaryLocations&finder=${encodeURIComponent(finder)}`,
          { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
        d = res.ok ? await res.json() : null;
      } catch {}
      const list = d && d.items && d.items[0] && d.items[0].requisitionList;
      if (!list) break;
      answered = true;
      for (const j of list) if (discipline(j.Title)) hits.set(j.Id, j);
      if (list.length < 25) break;
    }
  }
  if (!answered) return null;
  return [...hits.values()].map(j => ({
    title: j.Title,
    location: [j.PrimaryLocation, ...(j.secondaryLocations || []).map(l => l.Name)].filter(Boolean).join('; '),
    url: `${host}/hcmUI/CandidateExperience/en/sites/${site}/job/${j.Id}`,
    posted: j.PostedDate,
    type: j.ContractType || j.JobSchedule,
    work: j.WorkplaceType,
  }));
}

/* A Workday site can hold thousands of roles, so it is searched for the
   creative ones rather than read whole, and only those still young enough
   to show are opened for their date and country. */
const WD_TERMS = ['design', 'designer', 'creative', 'brand', 'UX', 'motion', 'copywriter',
  'illustrator', 'art director', 'animator', 'visual', 'video', 'content'];
const WD_PAGE = 20, WD_MAX = 200;

async function workdayCall(base, path, body) {
  try {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

const workdayBase = (slug) => {
  const [host, site] = slug.split('/');
  return host && site && `https://${host}.myworkdayjobs.com/wday/cxs/${host.split('.')[0]}/${site}`;
};

async function readWorkday(slug) {
  const base = workdayBase(slug);
  if (!base) return null;
  const hits = new Map();
  let answered = false;
  for (const searchText of WD_TERMS) {
    for (let offset = 0; offset < WD_MAX; offset += WD_PAGE) {
      const d = await workdayCall(base, '/jobs', { appliedFacets: {}, limit: WD_PAGE, offset, searchText });
      if (!d) break;
      answered = true;
      for (const j of d.jobPostings || [])
        /* "Posted 30+ Days Ago" may still be inside the limit; the role's own date decides. */
        if (j.externalPath && discipline(j.title)) hits.set(j.externalPath, j);
      if (offset + WD_PAGE >= (d.total || 0)) break;
    }
  }
  if (!answered) return null;
  const details = await pool([...hits.keys()], 5, p => workdayCall(base, p));
  return details.filter(Boolean).map(d => {
    const i = d.jobPostingInfo || {};
    const req = i.jobRequisitionLocation || {};
    const where = [i.location || req.descriptor, (req.country || i.country || {}).descriptor]
      .filter(Boolean).join(', ');
    return {
      title: i.title,
      location: [where, ...(i.additionalLocations || [])].join('; '),
      url: i.externalUrl,
      posted: i.startDate,
      type: i.timeType,
      work: i.remoteType,
    };
  });
}

/* Workday names the legal entity behind a role ("NL90 NETHERLANDS"), not
   the brand, so discover.js names the company after the site's owner in
   the address: philips.wd3/... -> Philips. */
const workdayOwner = slug => {
  const t = String(slug).split('.')[0].replace(/[-_]+/g, ' ');
  return t.length <= 4 ? t.toUpperCase() : t.replace(/\b\w/g, c => c.toUpperCase());
};

/* Personio's XML is flat - <position> holding plain text fields - so a
   couple of regexes read it without a parser dependency. */
const unXml = s => String(s || '')
  .replace(/^<!\[CDATA\[|\]\]>$/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').trim();

function xmlItems(xml, tag) {
  const items = [];
  for (const [, body] of xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))) {
    const item = {};
    for (const [, k, v] of body.matchAll(/<(\w+)>([^<]*|<!\[CDATA\[[\s\S]*?\]\]>)<\/\1>/g))
      if (!(k in item)) item[k] = unXml(v);
    items.push(item);
  }
  return items;
}

/* Teamtailor and Homerun nest their fields and put attributes on them, so
   they are read a block and a tag at a time. */
const xmlEsc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const xmlBlocks = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<${xmlEsc(tag)}\\b[^>]*>([\\s\\S]*?)</${xmlEsc(tag)}>`, 'g'))].map(m => m[1]);
const xmlTag = (xml, tag) => {
  const m = xml.match(new RegExp(`<${xmlEsc(tag)}\\b[^>]*>([\\s\\S]*?)</${xmlEsc(tag)}>`));
  return m ? unXml(m[1]) : '';
};

/* Homerun states pay as a sentence: "€35000.00 to €40000.00 per year". */
const SYMBOL = { '€': 'EUR', '£': 'GBP', '$': 'USD' };
function homerunPay(text) {
  const t = String(text || '');
  const n = [...t.matchAll(/(\d[\d,]*(?:\.\d+)?)/g)].map(m => Number(m[1].replace(/,/g, '')));
  if (!n.length) return null;
  const code = (t.match(/\b(EUR|GBP|USD|CHF|SEK|NOK|DKK|PLN|CZK)\b/) || [])[1];
  const sym = Object.keys(SYMBOL).find(s => t.includes(s));
  return { min: n[0], max: n[1], currency: code || SYMBOL[sym],
    interval: /hour/i.test(t) ? 'HOUR' : /month/i.test(t) ? 'MONTH' : /week/i.test(t) ? 'WEEK'
            : /day/i.test(t) ? 'DAY' : 'YEAR' };
}

/* JobPosting markup, wherever it sits in a page's JSON-LD: alone, in a list,
   or inside an @graph. */
function jobPostings(html) {
  const found = [];
  const walk = (x) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== 'object') return;
    const t = [].concat(x['@type'] || []);
    if (t.includes('JobPosting')) found.push(x);
    if (x['@graph']) walk(x['@graph']);
  };
  for (const [, body] of html.matchAll(
      /<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(body.trim())); } catch {}
  }
  return found;
}

const text = v => typeof v === 'string' ? v : (v && (v.name || v['@id'])) || '';

function postingRow(p, pageUrl) {
  const places = [].concat(p.jobLocation || []).map(l => {
    const a = (l && l.address) || {};
    const c = text(a.addressCountry);
    return [a.addressLocality, ISO[c.toUpperCase()] || c].filter(Boolean).join(', ');
  }).filter(Boolean);
  const remote = /telecommute/i.test(String(p.jobLocationType || ''));
  const v = (p.baseSalary && p.baseSalary.value) || {};
  return {
    title: unXml(p.title),
    location: places.join('; ') || (remote ? 'Remote' : ''),
    url: p.url || pageUrl,
    posted: p.datePosted,
    type: [].concat(p.employmentType || [])[0],
    work: remote ? 'remote' : '',
    pay: p.baseSalary && {
      min: v.minValue != null ? v.minValue : v.value, max: v.maxValue,
      currency: p.baseSalary.currency || v.currency,
      interval: String(v.unitText || 'YEAR').toUpperCase() },
  };
}

async function getPage(url) {
  try {
    const res = await fetch(url, {
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; HiddenJobs)' },
      signal: AbortSignal.timeout(20000),
    });
    return res.ok ? { url: res.url, html: await res.text() } : null;
  } catch { return null; }
}

/* A careers page usually lists roles and marks up only the role pages
   themselves, so when the list has no markup, follow its links that look
   like roles on the same site and read those. */
const ROLE_LINK = /\/(jobs?|careers?|positions?|openings?|vacanc|roles?|join|apply|stellen)/i;
const MAX_ROLE_PAGES = 40;

/* Many careers pages are a shop front for one of the boards above - an
   embed, or "Apply" links out to it. Then the board's feed is the better
   read: it has every role, and dates. */
const BOARD_LINKS = [
  ['greenhouse', /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board(?:\/js)?\?for=)?([\w-]+)/i],
  ['lever', /jobs\.lever\.co\/([\w.-]+)/i],
  ['ashby', /jobs\.ashbyhq\.com\/([\w.%-]+)/i],
  ['recruitee', /\/\/([\w-]+)\.recruitee\.com/i],
  ['personio', /\/\/([\w-]+)\.jobs\.personio\.(?:de|com)/i],
  ['workable', /apply\.workable\.com\/(?:api\/v\d\/widget\/accounts\/)?([\w-]+)/i],
  ['smartrecruiters', /(?:jobs|careers)\.smartrecruiters\.com\/([\w-]+)/i],
  ['teamtailor', /\/\/(?!app\.|www\.|support\.)([\w-]+)\.teamtailor\.com/i],
  ['breezy', /\/\/(?!www\.|app\.|api\.)([\w-]+)\.breezy\.hr/i],
  ['pinpoint', /\/\/(?!www\.|app\.|api\.)([\w-]+)\.pinpointhq\.com/i],
  ['homerun', /\/\/(?!www\.|app\.|help\.|static\.|cdn\.|feed\.|api\.|developers\.)([\w-]+)\.homerun\.co/i],
];

function boardOn(html) {
  for (const [ats, re] of BOARD_LINKS) {
    const m = html.match(re);
    if (m && !/^(embed|api|j|jobs|v\d)$/i.test(m[1])) return { ats, slug: m[1] };
  }
  return null;
}

async function readCareersPage(url) {
  const page = await getPage(url);
  if (!page) return null;
  let rows = jobPostings(page.html).map(p => postingRow(p, page.url));
  const board = !rows.length && boardOn(page.html);
  if (board) {
    const feed = await fetchFeed(board.slug, board.ats);
    if (feed) return feed.rows;
  }
  if (!rows.length) {
    const base = new URL(page.url);
    const links = new Set();
    for (const [, href] of page.html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)) {
      let u;
      try { u = new URL(unXml(href), base); } catch { continue; }
      if (u.host === base.host && u.pathname !== base.pathname
          && u.pathname.length > base.pathname.length && ROLE_LINK.test(u.pathname))
        links.add(u.href);
    }
    const pages = await pool([...links].slice(0, MAX_ROLE_PAGES), 5, getPage);
    rows = pages.filter(Boolean).flatMap(p => jobPostings(p.html).map(j => postingRow(j, p.url)));
  }
  /* Roles marked up together on one page share its address; give each its
     own, or the de-duplication below keeps only the first. */
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.url)) r.url += '#' + r.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    seen.add(r.url);
  }
  return rows;
}

/* Big brands' sitemaps run to thousands of pages - Nike's lists every role
   once per language - but a role's address almost always carries its
   title, so only the ones whose address reads as creative are opened. */
const SITEMAP_MAX_FILES = 40;
const SITEMAP_MAX_PAGES = 120;
const SITEMAP_MAX_AGE_DAYS = 75;
const JOB_PATH = /\/(jobs?|jobdetail|vacanc\w*|positions?|stellen\w*|offres?|openings?|roles?)(\/|$)/i;
const LANG_SEGMENT = /^(?:[a-z]{2}(?:[-_][a-z]{2})?|global)$/i;

async function sitemapsOf(url) {
  if (/\.xml(\.gz)?(\?|$)/i.test(url)) return [url];
  const page = await getPage(new URL('/robots.txt', url).href);
  const listed = page ? [...page.html.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]) : [];
  return listed.length ? listed : [new URL('/sitemap.xml', url).href];
}

async function sitemapEntries(urls) {
  const entries = [], queue = [...urls];
  for (let files = 0; queue.length && files < SITEMAP_MAX_FILES; files++) {
    const page = await getPage(queue.shift());
    if (!page) continue;
    if (/<sitemapindex/i.test(page.html)) {
      for (const [, loc] of page.html.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) queue.push(unXml(loc));
      continue;
    }
    for (const [, body] of page.html.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
      const loc = (body.match(/<loc>\s*([^<\s]+)\s*<\/loc>/) || [])[1];
      const mod = (body.match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/) || [])[1];
      if (loc) entries.push({ url: unXml(loc), lastmod: mod });
    }
  }
  return entries;
}

/* The words in an address: /de/senior-graphic-designer/job/R-1 -> "de senior graphic designer job R 1". */
const pathWords = u => {
  let p = new URL(u).pathname;
  try { p = decodeURIComponent(p); } catch {}
  return p.replace(/[\/_+\-]+/g, ' ').replace(/\s+/g, ' ').trim();
};

/* SAP SuccessFactors careers sites - common with big European employers -
   label each field on the page rather than marking up a JobPosting. */
function successFactorsRow(html, url) {
  const field = name => {
    const m = html.match(new RegExp(`data-careersite-propertyid="${name}"[^>]*>([\\s\\S]*?)</span>`));
    return m ? unXml(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
  };
  const title = field('title');
  if (!title) return null;
  const date = Date.parse(field('date'));
  const c = field('country'), country = ISO[c.toUpperCase()] || c, town = field('city');
  return {
    title,
    location: [town !== country && town, country].filter(Boolean).join(', '),
    url,
    posted: Number.isFinite(date) ? new Date(date).toISOString() : null,
    type: field('shifttype'),
  };
}

/* Some careers sites mark up only a role's title and write the rest as
   text - the BBC's says "LOCATION : London" and "Closing Date: 24 November
   2026", with no date it was posted. The closing date is kept so the role
   can be dated from when the board first saw it. */
function pageTextRow(html, url) {
  const t = (html.match(/itemprop="title"[^>]*>([\s\S]*?)<\//) || [])[1];
  const title = t && unXml(t.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (!title) return null;
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const where = (text.match(/\bLOCATION\s*:\s*(.{2,80}?)\s+(?:SALARY|CONTRACT|BAND|HOURS|JOB|DEPARTMENT|PROOF)\b/i) || [])[1];
  const closes = Date.parse((text.match(/Closing Date\s*:?\s*(\d{1,2}\s+[A-Za-z]+\s+20\d\d)/i) || [])[1]);
  return {
    title,
    location: where ? unXml(where).trim() : '',
    url,
    posted: null,
    closes: Number.isFinite(closes) ? new Date(closes).toISOString() : null,
  };
}

async function readSitemap(site) {
  const entries = await sitemapEntries(await sitemapsOf(site));
  if (!entries.length) return null;

  /* One address per role: the same path in every language is one role, and
     the English (or language-free) copy is the one kept. */
  const roles = new Map();
  for (const e of entries) {
    let u;
    try { u = new URL(e.url); } catch { continue; }
    if (!JOB_PATH.test(u.pathname)) continue;
    if (e.lastmod && Date.now() - Date.parse(e.lastmod) > SITEMAP_MAX_AGE_DAYS * 864e5) continue;
    const segs = u.pathname.split('/').filter(Boolean);
    const lang = segs.find(s => LANG_SEGMENT.test(s));
    const key = u.host + '/' + segs.filter(s => !LANG_SEGMENT.test(s)).join('/');
    const english = !lang || /^en/i.test(lang);
    const prev = roles.get(key);
    if (!prev || (english && !prev.english)) roles.set(key, { ...e, english });
  }

  const creative = [...roles.values()]
    .filter(e => { const w = pathWords(e.url); return CREATIVE.test(w) && !NOT_CREATIVE.test(w); })
    .sort((a, b) => String(b.lastmod || '').localeCompare(String(a.lastmod || '')))
    .slice(0, SITEMAP_MAX_PAGES);

  const pages = await pool(creative.map(e => e.url), 4, getPage);
  return pages.filter(Boolean).flatMap(p => {
    const marked = jobPostings(p.html).map(j => postingRow(j, p.url));
    if (marked.length) return marked;
    const sf = successFactorsRow(p.html, p.url);
    if (sf) return [sf];
    const plain = pageTextRow(p.html, p.url);
    return plain ? [plain] : [];
  });
}

/* What counts as a creative role at all. */
const CREATIVE = /(\bdesign|\bcreative|\billustrat|\bbrand\b|\bgraphic|\bux\b|\bui\b|\buser experience|\buser interface|\bmotion|\banimat|\bcopywriter|\bcontent design|\bcontent strateg|\bux writ|\bart director|\buser research|\btypograph|\bvisual|\bvideo editor|\bvideo artist|\bvideographer|\bcontent producer|\bsocial producer|\bstudio producer)/i;

/* Titles that use those words but are not these jobs. */
const NOT_CREATIVE = new RegExp([
  /* different profession entirely */
  'sales|account executive|recruiter|talent partner|solutions architect|solutions manager',
  'mechanical|electrical|civil|hardware|chip|silicon|wms|warehouse|architectural',
  /* "design engineer" is also a hardware and physics job title */
  'qpu|quantum|harness design|microwave|rf design|antenna|pcb|semiconductor|photonic',
  'optical design|thermal design|structural design|circuit design|cad designer|hvac',
  /* engineering roles that only mention design in passing */
  'engineering manager',
  '(ios|android|backend|back-end|frontend|front-end|full[- ]?stack|software|data|platform|infrastructure|security|qa|test|mobile|web|systems?)[- ]?\\s*engineer',
  /* research that is not design research */
  'security research|market research',
  /* commercial roles that borrow the words brand and creative */
  'partnerships?|enablement|business development|transformation owner|event manager',
  'creative strateg|performance creative(?! designer)|forward deployed|brand ambassador',
  'account manager|account director|client partner|design advisor',
  'organizational transformation|benefit design|insurance product',
  'product manager|planning manager|marketing specialist|engagement lead|ing[e\u00e9]nieur',
  /* manufacturers' engineering titles, common on Workday */
  'design (quality|transfer|assurance|verification|control|validation)',
  '(board|electronics?|firmware|asic|fpga|analog|power|process|validation|verification) design',
  'software designer|brand licensing|licensing manager',
  /* big brands: shop floor, tours and finance that name the brand or outlet */
  /* aerospace and industrial engineering on big brands' Workday sites */
  'airframe|avionic|aerodynamic|stress calculation|component design|electrification|visuali[sz]ation engineer',
  'animat(eur|rice)\\b(?! ?(2d|3d|motion))|controller|purchas|buyer|inköpare',
  /* shop floor */
  'brand representative|conseiller de vente|assistente alle vendite|verkoopmedewerker',
  /* teaching and academic research - design subjects, not design jobs */
  'lecturer|professor|teaching fellow|tutor\\b|course leader|subject leader|academic lead|head of programmes',
  'research (fellow|associate|assistant)|postdoc|post-doc|phd|doctoral|studentship|chair in|reader in',
  /* software roles that build user interfaces rather than design them */
  'ui software|software infrastructure|ui (developer|engineer)|frontend|front-end',
  /* chip design */
  '(physical|logical|logic|asic|rtl|analog|digital ic|soc) design',
  /* "designer" in IT, tooling, training and building-services titles */
  '(solution|solutions|it|sap|tooling|instructional|learning|project|piping|mould|mold|electrical|cad|bim|(?<!design )system) designer',
  'thesis|data analyst|multi-channel marketer|designer outlet|concept store|flagship store|retail assistant|sales assistant|brand specialist|fp&a|controlling|data visuali[sz]ation|events coordinator|brand homes?\\b|finance manager|programmer|sales associate|store manager|doradca|verk[a\u00e4]ufer',
].join('|'), 'i');

/* Which bucket a role belongs in. First match wins, so order matters:
   seniority beats craft, and the narrow crafts are tested before the wide
   ones. Anything creative that fits none of them lands in Other. */
const DISCIPLINES = [
  ['Leadership',   /\b(head of (design|creative|brand|ux|product)|(design|creative|art|brand) director|director,? of (product |global )?(design|ux|creative|brand)|(vp|vice president),? (of )?(design|creative|ux)|design manager|design lead|creative lead|director,? ux|director ux design)\b/i],
  ['Research',     /\b(ux research|uxr|user research|design research|user experience research|researcher)/i],
  ['Content',      /\b(content design|content strateg|ux writ|ux copy|copywriter|content lead|content producer)/i],
  ['Motion',       /(\bmotion|\banimator|\banimation|\b3d |\bvideo editor|\bvideo artist|\bvideographer)/i],
  ['Design ops',   /\b(design ops|design operations|design program|design producer|creative operations|production design)/i],
  ['Brand',        /(\bbrand|\bgraphic design|\bvisual identity|\bvisual design|\bcommunications design|\bpackaging|\bmarketing design|\billustrat)/i],
  ['Product & UX', /(\bproduct design|\busability|\bservice design|\bexperience design|\bconversational design|\bproduct experience design|\bux\b|\bui\b|\buser experience|\buser interface|\binteraction design|\bdesign system|\bdesign engineer|\bdesign technologist|\bdigital design|\bweb design)/i],
];

/* "Brand" alone names marketing - brand managers, brand marketing, brand
   support - or a team ("Analytics Engineer, Brand"). It counts only beside
   a word for making the brand: designing, writing or filming it. */
const BRAND_MAKING = /design|creative|visual|identity|art director|illustrat|copy|text lead|motion|video|film|photo|animat|content creator|3d\b|typograph|graphic/i;

function discipline(title) {
  if (!title || !CREATIVE.test(title) || NOT_CREATIVE.test(title)) return null;
  if (/\bbrand/i.test(title) && !BRAND_MAKING.test(title)) return null;
  for (const [name, re] of DISCIPLINES) if (re.test(title)) return name;
  return 'Other';
}

/* Employment type. Lever and Ashby publish it; Greenhouse does not, so for
   those it is read off the title, defaulting to full-time. */
const TYPE_WORDS = [
  ['Internship', /\b(intern|working student|werkstudent|placement|apprentice|graduate scheme|praktikum|stage\b)/i],
  ['Contract',   /\b(contract|contractor|freelance|fixed[- ]term|\bftc\b|maternity cover|interim|temporary|temp\b)\b/i],
  ['Part-time',  /\b(part[- ]time|teilzeit|0\.[1-9] fte|\d0% fte)\b/i],
];

function employmentType(raw, title) {
  /* A board's own field says FullTime for a Werkstudent and for a twelve-month
     contract alike, so an explicit title wins over a generic label. */
  const t = String(title || '').replace(/[_|/]+/g, ' ');
  for (const [name, re] of TYPE_WORDS) if (re.test(t)) return name;
  const r = String(raw || '').toLowerCase().replace(/[^a-z]/g, '');
  if (r) {
    if (r.startsWith('intern')) return 'Internship';
    if (r.startsWith('parttime')) return 'Part-time';
    if (r.startsWith('fulltime')) return 'Full-time';
    if (r.startsWith('contract') || r.startsWith('temporary')) return 'Contract';
    if (r.includes('freelance') || r.includes('fixedterm')) return 'Contract';
  }
  return 'Full-time';
}

/* Remote / Hybrid / On-site. Lever states it outright and Ashby has a remote
   flag; otherwise it is read off the location, and a location that says
   nothing is treated as on-site. */
function workplace(raw, loc) {
  const r = String(raw || '').toLowerCase();
  if (r.includes('hybrid')) return 'Hybrid';
  if (r.includes('remote')) return 'Remote';
  const l = String(loc || '');
  if (/\bhybrid\b/i.test(l)) return 'Hybrid';
  if (/\bremote\b|\bwork from home\b|\bfully distributed\b/i.test(l)) return 'Remote';
  return 'On-site';
}

const NOT_A_CITY = new RegExp('^(' + [
  'remote|hybrid|on-?site|in-?office|anywhere|worldwide|global|flexible',
  'multiple locations|various|any location|distributed|field|home|hq|headquarters',
  'europe|emea|apac|americas|north america|south america|latam|asia|africa|middle east',
  'united states|usa|us|uk|united kingdom|england|scotland|wales|ireland|germany|deutschland',
  'france|spain|portugal|italy|netherlands|belgium|poland|denmark|sweden|norway|finland',
  'switzerland|austria|czechia|czech republic|hungary|romania|bulgaria|serbia|croatia|greece',
  'lithuania|latvia|estonia|ukraine|turkey|luxembourg|canada|mexico|brazil|argentina|colombia',
  'chile|peru|india|singapore|philippines|indonesia|malaysia|vietnam|thailand|japan',
  'south korea|china|hong kong|taiwan|australia|new zealand|israel|uae|kuwait|saudi arabia',
  'egypt|south africa|nigeria|kenya|other|not stated',
].join('|') + ')$', 'i');

/* Country, from a free-text location. */
const COUNTRIES = [
  ['Australia',      /\bnew south wales\b/],
  ['United Kingdom', /\b(uk|united kingdom|england|scotland|wales|london|manchester|bristol|edinburgh|glasgow|cambridge|oxford|leeds|brighton|cardiff|reading|belfast)\b/],
  ['Ireland',        /\b(dublin|ireland|cork)\b/],
  ['Germany',        /\b(berlin|munich|munchen|hamburg|frankfurt|cologne|koln|dusseldorf|stuttgart|germany|deutschland)\b/],
  ['France',         /\b(paris|france|lyon|bordeaux|marseille|nantes|toulouse|lille)\b/],
  ['Netherlands',    /\b(amsterdam|rotterdam|utrecht|eindhoven|almere|the hague|netherlands)\b/],
  ['Spain',          /\b(madrid|barcelona|valencia|seville|malaga|spain)\b/],
  ['Portugal',       /\b(lisbon|lisboa|porto|portugal)\b/],
  ['Italy',          /\b(milan|milano|rome|roma|turin|italy)\b/],
  ['Poland',         /\b(warsaw|warszawa|krak|wroc|gdansk|poznan|poland)\b/],
  ['Denmark',        /\b(copenhagen|kobenhavn|aarhus|denmark)\b/],
  ['Sweden',         /\b(stockholm|gothenburg|malmo|sweden)\b/],
  ['Norway',         /\b(oslo|norway)\b/],
  ['Finland',        /\b(helsinki|finland)\b/],
  ['Switzerland',    /\b(zurich|zuerich|geneva|basel|lausanne|switzerland)\b/],
  ['Austria',        /\b(vienna|wien|austria)\b/],
  ['Belgium',        /\b(brussels|antwerp|ghent|belgium)\b/],
  ['Czechia',        /\b(prague|praha|brno|czech)\b/],
  ['Hungary',        /\b(budapest|hungary)\b/],
  ['Romania',        /\b(bucharest|cluj|romania)\b/],
  ['Bulgaria',       /\b(sofia|bulgaria)\b/],
  ['Serbia',         /\b(belgrade|novi sad|serbia)\b/],
  ['Croatia',        /\b(zagreb|croatia)\b/],
  ['Greece',         /\b(athens|greece)\b/],
  ['Lithuania',      /\b(vilnius|kaunas|lithuania)\b/],
  ['Latvia',         /\b(riga|latvia)\b/],
  ['Estonia',        /\b(tallinn|tartu|estonia)\b/],
  ['Ukraine',        /\b(kyiv|kiev|lviv|ukraine)\b/],
  ['Turkey',         /\b(istanbul|ankara|turkey|turkiye)\b/],
  ['Luxembourg',     /\bluxembourg\b/],
  ['United States',  /\b(usa|u\.s\.|united states|new york|nyc|brooklyn|san francisco|bay area|seattle|austin|boston|chicago|los angeles|denver|atlanta|miami|portland|remote, us)\b/],
  ['Canada',         /\b(canada|toronto|vancouver|montreal|ottawa)\b/],
  ['Mexico',         /\b(mexico|guadalajara|monterrey)\b/],
  ['Brazil',         /\b(brazil|brasil|sao paulo|rio de janeiro)\b/],
  ['Argentina',      /\b(argentina|buenos aires)\b/],
  ['Colombia',       /\b(colombia|bogota|medellin)\b/],
  ['Chile',          /\b(chile|santiago)\b/],
  ['Peru',           /\b(peru|lima)\b/],
  ['India',          /\b(india|bangalore|bengaluru|mumbai|delhi|gurgaon|hyderabad|pune|chennai)\b/],
  ['Singapore',      /\bsingapore\b/],
  ['Philippines',    /\b(philippines|manila|cebu)\b/],
  ['Indonesia',      /\b(indonesia|jakarta)\b/],
  ['Malaysia',       /\b(malaysia|kuala lumpur)\b/],
  ['Vietnam',        /\b(vietnam|hanoi|ho chi minh)\b/],
  ['Thailand',       /\b(thailand|bangkok)\b/],
  ['Japan',          /\b(japan|tokyo|osaka)\b/],
  ['South Korea',    /\b(south korea|seoul)\b/],
  ['China',          /\b(china|beijing|shanghai|shenzhen)\b/],
  ['Hong Kong',      /\bhong kong\b/],
  ['Taiwan',         /\b(taiwan|taipei)\b/],
  ['Australia',      /\b(australia|sydney|melbourne|brisbane)\b/],
  ['New Zealand',    /\b(new zealand|auckland|wellington)\b/],
  ['Israel',         /\b(israel|tel aviv)\b/],
  ['UAE',            /\b(dubai|abu dhabi|uae|united arab)\b/],
  ['Kuwait',         /\bkuwait\b/],
  ['Saudi Arabia',   /\b(saudi|riyadh|jeddah)\b/],
  ['Egypt',          /\b(egypt|cairo)\b/],
  ['South Africa',   /\b(south africa|cape town|johannesburg)\b/],
  ['Nigeria',        /\b(nigeria|lagos)\b/],
  ['Kenya',          /\b(kenya|nairobi)\b/],
  ['Iceland',        /\b(iceland|reykjavik)\b/],
  ['Slovenia',       /\b(slovenia|ljubljana)\b/],
  ['Slovakia',       /\b(slovakia|bratislava|kosice)\b/],
  ['Malta',          /\b(malta|valletta)\b/],
  ['Cyprus',         /\b(cyprus|nicosia|limassol)\b/],
  ['Georgia (country)', /\b(tbilisi)\b/],
  ['Kazakhstan',     /\b(kazakhstan|almaty|astana)\b/],
  ['Morocco',        /\b(morocco|casablanca|marrakesh|rabat)\b/],
  ['Ghana',          /\b(ghana|accra)\b/],
  ['Uruguay',        /\b(uruguay|montevideo)\b/],
  ['Costa Rica',     /\b(costa rica|san jose, cr)\b/],
  ['Armenia',        /\b(armenia|yerevan)\b/],
  ['Moldova',        /\b(moldova|chisinau)\b/],
  ['Bosnia',         /\b(bosnia|sarajevo)\b/],
  ['North Macedonia',/\b(macedonia|skopje)\b/],
  ['Albania',        /\b(albania|tirana)\b/],
  ['Montenegro',     /\bmontenegro\b/],
  ['Pakistan',       /\b(pakistan|karachi|lahore|islamabad)\b/],
  ['Bangladesh',     /\b(bangladesh|dhaka)\b/],
  ['Sri Lanka',      /\b(sri lanka|colombo)\b/],
  ['Nepal',          /\b(nepal|kathmandu)\b/],
];

/* Places the table does not know. A location like "Reykjavik, Iceland" names
   its country in the last segment, so take it - but only when there IS a last
   segment, or a bare town name would be mistaken for a country. */
const US_STATES = new RegExp('^(' + [
  'alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia',
  'hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland',
  'massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada',
  'new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma',
  'oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah',
  'vermont|virginia|washington|west virginia|wisconsin|wyoming',
].join('|') + ')$', 'i');

/* Country names said outright. They outrank any city in the same location:
   "Cambridge (US), Massachusetts, United States" is in America, though
   Cambridge on its own reads as England. */
const NAMED_COUNTRY = [
  ['United States', /\b(united states( of america)?|usa|u\.s\.a?\.?)\b|\((us|usa)\)|,\s*us\s*$/],
  ['Canada', /\bcanada\b|\(ca\)/], ['Australia', /\baustralia\b/], ['India', /\bindia\b/],
  ['Mexico', /\bmexico\b/], ['Brazil', /\bbra[sz]il\b/], ['Singapore', /\bsingapore\b/],
  ['China', /\bchina\b/], ['Japan', /\bjapan\b/], ['South Africa', /\bsouth africa\b/],
  ['United Kingdom', /\b(united kingdom|england|scotland|wales|northern ireland)\b/],
];

function country(loc) {
  const raw = String(loc || '');
  const l = raw.toLowerCase();
  /* A location naming one country outright is taken at its word; one naming
     several ("London; New York") is left to the first place listed below. */
  const named = NAMED_COUNTRY.filter(([, re]) => re.test(l.replace(/new south wales/g, '')));
  if (!named.length && raw.split(/[;,]/).some(p => US_STATES.test(p.replace(/\(.*?\)/g, '').trim())))
    named.push(['United States']);
  const european = COUNTRIES.filter(([n, re]) => EUROPE.has(n) &&
    new RegExp(`\\b${n.toLowerCase()}\\b`).test(l));
  if (named.length === 1 && !european.some(([n]) => n !== named[0][0])) return named[0][0];
  for (const [name, re] of COUNTRIES) if (re.test(l)) return name;

  const parts = raw.split(/[;,]/).map(x => x.replace(/\(.*?\)/g, '').trim()).filter(Boolean);
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (last.length >= 4 && /^[\p{L}\p{M} '.-]+$/u.test(last)
        && !NOT_A_CITY.test(last) && !US_STATES.test(last)
        && !/\b(voivodeship|province|state|region|county|district|area|metro)\b/i.test(last)) {
      return last.replace(/\b\w/g, c => c.toUpperCase());
    }
  }
  /* These only reached here because the Europe gate let them through: remote
     and open to Europe. "Other" tells the reader nothing; this does. */
  if (/\b(europe|emea|remote|global|worldwide|anywhere)\b/i.test(raw)) return 'Europe-wide';
  return 'Other';
}

/* City. Locations are free text, so take the first segment that looks like a
   place name rather than a country, a region or the word Remote. */
const CITY_ALIAS = {
  warszawa: 'Warsaw', munchen: 'Munich', muenchen: 'Munich', koln: 'Cologne',
  koeln: 'Cologne', zuerich: 'Zurich', wroclaw: 'Wroclaw', krakow: 'Krakow',
  lisboa: 'Lisbon', milano: 'Milan', roma: 'Rome', praha: 'Prague',
  wien: 'Vienna', kobenhavn: 'Copenhagen', nyc: 'New York',
  'new york city': 'New York', bengaluru: 'Bangalore', kiev: 'Kyiv',
  zurich: 'Zurich', 'sf': 'San Francisco', 'bay area': 'San Francisco',
};

function city(loc) {
  const raw = String(loc || '');
  for (let part of raw.split(/[;,/]|\s+-\s+|\s+or\s+|\s+and\s+/i)) {
    part = part.replace(/\(.*?\)/g, '')            // drop "(UK)"
               .replace(/^(uk|us|usa|de|fr|es|nl)\s+/i, '')  // drop "UK London"
               .replace(/[^\p{L}\p{M}\s'.-]/gu, '')
               .replace(/\s+/g, ' ').trim()
               .replace(/\s+(office|hq|headquarters)$/i, '')    // "Paris office" -> "Paris"
               .replace(/^(remote|hybrid|on-?site|wfh)\s+/i, '') // "Remote UK" -> "UK"
               .replace(/\s+(remote|hybrid|on-?site)$/i, '');
    if (!part || part.length < 2 || part.length > 28) continue;
    if (/^all\s/i.test(part)) continue;              // "All France" is a country
    if (NOT_A_CITY.test(part)) continue;
    if (/\b(voivodeship|province|state|region|county|district|area|metro|prefecture)\b/i.test(part)) continue;
    const key = part.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (CITY_ALIAS[key]) return CITY_ALIAS[key];
    return part;
  }
  return null;
}

/* The board is European. A role qualifies if it sits in a European country,
   or if it is remote and open widely enough that someone in Europe could take
   it. A remote role pinned to another country usually needs the right to work
   there, so "Remote - United States" does not qualify. */
const EUROPE = new Set([
  'United Kingdom','Ireland','Germany','France','Netherlands','Spain','Portugal',
  'Italy','Poland','Denmark','Sweden','Norway','Finland','Switzerland','Austria',
  'Belgium','Czechia','Hungary','Romania','Bulgaria','Serbia','Croatia','Greece',
  'Lithuania','Latvia','Estonia','Ukraine','Luxembourg','Iceland','Slovenia',
  'Slovakia','Malta','Cyprus','Turkey','Moldova','Bosnia','North Macedonia',
  'Albania','Montenegro',
]);
const OPEN_TO_EUROPE = /\b(europe|emea|global|worldwide|anywhere)\b/i;

/* "Remote - Anywhere - USA" is anywhere in America: a remote role counts as
   open to Europe only when no country outside Europe is named. */
const inEurope = (countryName, loc, work) =>
  EUROPE.has(countryName) ||
  (work === 'Remote' && ['Europe-wide', 'Other'].includes(countryName) &&
   (OPEN_TO_EUROPE.test(loc) || /^\s*remote\s*$/i.test(loc)));

/* A title with its country taken out, so "Video Editor (Remote - Austria)"
   and "Video Editor (Remote - Greece)" are recognised as one role. */
const COUNTRY_WORDS = new RegExp('\\b(' + [...EUROPE, 'Europe', 'EMEA', 'Czech Republic', 'UK']
  .map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'gi');
const roleName = t => String(t).replace(COUNTRY_WORDS, ' ')
  .replace(/[\s\-\u2013\u2014()|,\/]+/g, ' ').trim().toLowerCase();

/* A role has to be two months old at most. Design roles - senior product
   design above all - often stay open for weeks, so a month hid real
   vacancies; much older and the board shows jobs that have quietly closed. */
const MAX_AGE_DAYS = 60;
const isRecent = (posted) => {
  const t = Date.parse(posted);
  return Number.isFinite(t) && Date.now() - t <= MAX_AGE_DAYS * 864e5;
};

/* Guess the board name from the company name. */
function slugsFor(name) {
  const base = name.toLowerCase().trim()
    .replace(/\b(ltd|limited|inc|llc|gmbh|bv|ab|oy|sa|plc|group|the)\b/g, '')
    .replace(/&/g, 'and').replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ').trim();
  return [...new Set([base.replace(/ /g, ''), base.replace(/ /g, '-')])].filter(Boolean);
}

/* "Starling Bank" and "Starling Bank Ltd" are the same owner; "Sky" and
   "Skyline Plumbing" are not. */
const bare = s => String(s || '').toLowerCase()
  .replace(/\b(ltd|limited|inc|llc|gmbh|bv|ab|oy|sa|sas|plc|group|the|ag|se|as)\b/g, '')
  .replace(/[^a-z0-9]/g, '');
const sameOwner = (a, b) => bare(a) && bare(a) === bare(b);

/* `guessFor` is set when the slug was guessed from a company name rather
   than confirmed, so the board has to prove it is that company's. */
async function fetchFeed(slug, ats, guessFor) {
  const board = ATS[ats];
  try {
    if (board.load) {
      const rows = await board.load(slug);
      return rows && { slug, ats, rows: rows.filter(r => r.title && r.url) };
    }
    const xml = board.format === 'xml';
    const res = await fetch(board.url(slug), {
      headers: { accept: xml ? 'application/xml' : 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const data = xml ? await res.text() : await res.json();
    if (guessFor && board.isFeed && !board.isFeed(data)) return null;
    if (guessFor && board.owner && !sameOwner(board.owner(data), guessFor)) return null;
    if (!guessFor && board.format === 'xml' && !board.isFeed(data)) return null;
    const rows = board.rows(data, slug).filter(r => r.title && r.url);
    return { slug, ats, rows };
  } catch { return null; }
}

async function pool(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size)
    out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

/* RSS, so people can follow new roles without visiting: one feed of every
   role and one per discipline. Newest first, the latest hundred each. */
const SITE = (process.env.SITE_URL || 'https://sarabrunettini.github.io/hiddenjobs/').replace(/\/?$/, '/');
const FEEDS = { 'Product & UX': 'product-ux', 'Brand': 'brand', 'Motion': 'motion', 'Content': 'content',
  'Research': 'research', 'Design ops': 'design-ops', 'Leadership': 'leadership', 'Other': 'other' };
const SITE_SLUG = { 'Product & UX': 'ux', 'Design ops': 'design-ops' };
const xmlText = t => String(t == null ? '' : t)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function rss(title, link, jobs) {
  const items = jobs.slice(0, 100).map(j => {
    const facts = [j.company, j.location, j.discipline, j.type, j.workplace, j.salary].filter(Boolean).join(' · ');
    return `  <item>
   <title>${xmlText(`${j.title} — ${j.company}`)}</title>
   <link>${xmlText(j.url)}</link>
   <guid isPermaLink="true">${xmlText(j.url)}</guid>
   ${j.posted ? `<pubDate>${new Date(j.posted + 'T08:00:00Z').toUTCString()}</pubDate>` : ''}
   <category>${xmlText(j.discipline)}</category>
   <description>${xmlText(facts)}</description>
  </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
 <channel>
  <title>${xmlText(title)}</title>
  <link>${xmlText(link)}</link>
  <description>Design jobs across Europe, read from each company's own careers page. Updated every morning.</description>
  <language>en</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items}
 </channel>
</rss>
`;
}

function writeFeeds(jobs) {
  fs.writeFileSync(`${__dirname}/feed.xml`, rss('Hidden Jobs', SITE, jobs));
  fs.mkdirSync(`${__dirname}/feeds`, { recursive: true });
  for (const [disc, file] of Object.entries(FEEDS)) {
    const slug = SITE_SLUG[disc] || file;
    fs.writeFileSync(`${__dirname}/feeds/${file}.xml`,
      rss(`Hidden Jobs: ${disc}`, `${SITE}?d=${slug}`, jobs.filter(j => j.discipline === disc)));
  }
}

/* discover.js reads feeds the same way, so the readers are shared. */
module.exports = { ATS, fetchFeed, pool, discipline, country, workplace, inEurope, workdayOwner, boardOn, writeFeeds };
if (require.main !== module) return;

(async () => {
  if (typeof fetch !== 'function') {
    console.error('Needs Node 18+.'); process.exit(1);
  }

  /* One company per line. A line may name its board outright —
       Fever | feverup | greenhouse
     — or, with no feed, its careers page —
       Atomix | https://atomix.ai/careers | page
     — and otherwise the board name is guessed from the company name. */
  const pinned = {};
  const names = fs.readFileSync(`${__dirname}/companies.txt`, 'utf8')
    .split('\n').map(s => s.trim())
    .filter(s => s && !s.startsWith('#'))
    .map(line => {
      const [name, slug, ats] = line.split('|').map(p => p.trim());
      if (slug && ATS[ats]) pinned[name] = { slug, ats };
      return name;
    });

  /* A confirmed board is remembered, so we stop guessing after the first
     success and the run gets faster over time. */
  /* Roles that give only a closing date are dated from the day the board
     first saw them, which the last jobs.json remembers. */
  const firstSeen = {};
  try {
    for (const j of JSON.parse(fs.readFileSync(`${__dirname}/jobs.json`, 'utf8')).jobs || [])
      if (j.posted) firstSeen[j.url] = j.posted;
  } catch {}
  const today = new Date().toISOString().slice(0, 10);

  let known = {};
  try { known = JSON.parse(fs.readFileSync(`${__dirname}/companies.json`, 'utf8')); } catch {}

  const targets = [];
  for (const name of names) {
    const hit = pinned[name] || known[name];
    if (hit) { targets.push({ name, slug: hit.slug, ats: hit.ats }); continue; }
    for (const slug of slugsFor(name))
      for (const ats of Object.keys(ATS))
        if (!ATS[ats].pinnedOnly) targets.push({ name, slug, ats, guess: true });
  }
  for (const t of targets) if (!t.guess) DIRECT_BOARDS.add(`${t.ats}:${String(t.slug).toLowerCase()}`);

  console.log(`${names.length} companies -> ${targets.length} feed requests`);
  const feeds = (await pool(targets, 20, t =>
    fetchFeed(t.slug, t.ats, t.guess && t.name).then(r => r && { ...r, name: t.name })
  )).filter(Boolean);

  /* Keep the richest feed per company. */
  const best = new Map();
  for (const f of feeds) {
    const prev = best.get(f.name);
    if (!prev || f.rows.length > prev.rows.length) best.set(f.name, f);
  }

  /* Every company we have ever confirmed keeps its entry, so a quiet board
     is never re-guessed and a company can sit on the list for months before
     it posts anything. */
  const registry = {}, jobs = [];
  for (const name of names) if (known[name]) registry[name] = known[name];
  let scanned = 0;
  for (const [name, f] of best) {
    registry[name] = { slug: f.slug, ats: f.ats, seen: new Date().toISOString().slice(0, 10) };
    scanned += f.rows.length;
    for (const r of f.rows) {
      const disc = discipline(r.title);
      if (!disc) continue;
      if (!r.posted && (r.undated || (r.closes && Date.parse(r.closes) > Date.now())))
        r.posted = firstSeen[r.url] || today;
      if (!isRecent(r.posted)) continue;
      const loc = (r.location || 'Not stated').trim();
      const where = country(loc);
      const work = workplace(r.work, loc);
      if (!inEurope(where, loc, work)) continue;
      jobs.push({
        title: r.title.trim(),
        company: r.company || name,
        location: loc,
        country: where,
        city: city(loc),
        discipline: disc,
        type: employmentType(r.type, r.title),
        workplace: work,
        salary: r.salaryText || salary(r.pay),
        url: r.url,
        posted: r.posted ? String(r.posted).slice(0, 10) : null,
        ...(r.via && { via: r.via }),
      });
    }
  }

  /* The same role can appear twice under different guessed slugs, and some
     companies post one remote role once per country - forty copies of one
     "Product Designer". Each becomes a single card naming its countries. */
  const seenUrl = new Set(), byRole = new Map(), unique = [];
  for (const j of jobs) {
    if (seenUrl.has(j.url)) continue;
    seenUrl.add(j.url);
    const key = `${j.company}|${roleName(j.title)}`;
    const first = byRole.get(key);
    if (!first) { byRole.set(key, j); unique.push(j); continue; }
    first.copies = (first.copies || [first]).concat(j);
  }
  for (const j of unique) {
    if (!j.copies) continue;
    const places = [...new Set(j.copies.map(c => c.location))];
    const countries = [...new Set(j.copies.map(c => c.country))];
    j.location = places.length <= 3 ? places.join('; ')
      : `${places.slice(0, 2).join('; ')} and ${places.length - 2} more`;
    if (countries.length > 1) { j.country = 'Europe-wide'; j.city = null; }
    j.posted = j.copies.map(c => c.posted).filter(Boolean).sort().pop() || j.posted;
    delete j.copies;
  }
  unique.sort((a, b) => String(b.posted || '').localeCompare(String(a.posted || '')));

  const out = {
    updated: new Date().toISOString(),
    companies: Object.keys(registry).length,
    count: unique.length,
    jobs: unique,
  };

  fs.writeFileSync(`${__dirname}/jobs.json`, JSON.stringify(out, null, 1));
  writeFeeds(unique);
  fs.writeFileSync(`${__dirname}/companies.json`, JSON.stringify(registry, null, 1));

  const tally = key => unique.reduce((m, j) => (m[j[key]] = (m[j[key]] || 0) + 1, m), {});
  const show = obj => Object.entries(obj).sort((a, b) => b[1] - a[1])
    .forEach(([k, n]) => console.log(`  ${String(k).padEnd(16)} ${n}`));

  console.log(`\n${best.size}/${names.length} boards live (${Math.round(best.size / names.length * 100)}%)`);
  console.log(`${scanned} open roles scanned, ${unique.length} creative\n`);
  show(tally('discipline'));
  console.log('');
  show(tally('workplace'));
  console.log('');
  show(tally('type'));
  console.log(`\n${new Set(unique.map(j => j.city).filter(Boolean)).size} cities, ` +
              `${new Set(unique.map(j => j.country)).size} countries`);
  console.log('Wrote jobs.json');
})();
