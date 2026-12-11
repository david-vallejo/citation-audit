# Logo continuity check

## The idea
Flag listings that show an old logo, the same way the tool flags wrong phones and addresses, so the brand looks the same everywhere.

## What it needs
1. **The current logo as a canonical fact**, from the Google Business Profile or the website header (the site's logo file).
2. **Each listing's logo.** Grab the profile/logo image when the audit loads each listing (Yelp, Facebook, BBB, etc. each put it in a different spot).
3. **A comparison.**
   - Perceptual hashing: cheap and fast, good at "same image, resized".
   - Claude vision: better at "same logo, different crop/background" vs "old logo", and can say what's different. Costs a little per image.
   - Likely best: hash first, send only the unclear ones to Claude.
4. **Report.** A Logo column in the Full Citation List: Current / Old logo / No logo / Couldn't check, with the listing's image linked.

## Open questions
- Do we have clients' old logos on file? Showing "this is the old logo" is clearer than "doesn't match".
- Some sites show a photo instead of a logo. Treat that as "no logo" rather than "wrong".
