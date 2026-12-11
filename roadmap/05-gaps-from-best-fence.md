# Gaps found on the Best Fence run (2026-12-11)

Wrike task: https://www.wrike.com/open.htm?id=4610667525

1. **Discovery only searched the Google phone and current address.** It never searched other phones (website's (513) 201-7346, old (513) 643-1874) or the old address (7552 Tepperwood Dr). Manta, Superpages and YellowPages were found by hand.
   Fix: let a client have "other known phones / old addresses / old domains" and search all of them.
2. **ScraperAPI Google search failed** (500 errors) on 4 of 15 queries; a SerpAPI rerun filled the gap.
   Fix: retry failed queries on the other provider automatically.
3. **Credits ran out mid-run.** The old ScraperAPI key hit its limit during discovery.
   Fix: check remaining credits before a run and warn.
4. **Local reports are raw CSVs.** The deliverable is the Equisafe-style xlsx (Full Citation List / Summary / Web Mentions) with wrong values highlighted red.
   Fix: build the xlsx directly in the tool.
5. **Call-tracking numbers.** Best Fence's GBP number (960-3367) is probably a CallRail tracking number, and the website shows the real one (201-7346). The tool flagged the real number as wrong.
   Fix: store a client's tracking numbers and treat them as valid (or ask which is the real one before reporting).
6. **Duplicates aren't grouped.** 2 Yelp and 4 MapQuest listings for the same business.
   Fix: group listings by site and flag duplicates in their own column.
7. **Inconsistent reads.** LinkedIn's website read as misspelled on one run and correct on the next.
   Fix: re-check disagreements, or mark them "Check Manually".
8. **Wrong-business matches.** A HomeAdvisor "Best Fence" was a different company in Grafton, OH.
   Fix: auto-reject listings whose city/phone don't match anything known.
