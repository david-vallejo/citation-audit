# Majestic / backlink discovery

## The idea
Majestic keeps an index of backlinks. Many directory listings (Yelp, BBB, Manta, local directories) link to the client's website, so pulling the client's backlinks finds listings that Google searches miss.

## What it would add
- **More complete discovery.** On Best Fence, search-based discovery missed Manta and Superpages until we searched by hand. Backlinks would catch listings like those.
- **Old domains.** Pull backlinks to any old domain too (Best Fence: bestfencepros.com). Listings pointing to an old domain are the most likely to have outdated details.
- **Historic index.** Includes links that were removed, so it can surface listings that changed or went away.
- **Trust Flow.** Rank listings by authority so the team fixes the most important ones first.

## What it won't do
- Only finds listings that link to the site. Many don't (lots of MapQuest/aggregator pages, wheree, maptons). Nextdoor needs a login.
- Reports links, not name/address/phone. The tool still loads each listing and checks it against Google.
- Doesn't cover the data aggregators (Data Axle, Neustar, etc.). That needs BrightLocal or Yext.

## How it fits the tool
Add a discovery step: pull backlinks for the client domain and old domains, keep the ones on known directory/citation sites, add them to the citation list. The audit step stays the same.

## Cost / access
- Pulling data automatically needs Majestic's API, which is on the expensive plans (roughly a few hundred dollars a month; confirm current pricing).
- **First check whether Dotcom already pays for Majestic, Ahrefs or Semrush.** Any of them works the same way here.
- Cheap fallback: export a backlink CSV by hand from whatever tool we have and import it into the citation list.

## Open questions
- Which backlink tool does Dotcom already have, and does the plan include API access?
- How many clients a month would we run? (Drives API cost.)
