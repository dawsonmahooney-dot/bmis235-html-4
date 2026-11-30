# Office Hours — BMIS 235 HTML 4 (Path 2)

An AI tutor that reads your course material (PDF, link, or pasted notes), summarizes it, and talks you through it like a teacher in office hours, plus a Study Lab (quiz, flashcards, teach-back) and a Progress page that tracks whether it's working.

```
public/            the website (static HTML/CSS/JS)
  index.html       home page: problem statement → tools → "Did it work?"
  tutor.html       Tool 1: AI Tutor (upload + summary + chat)
  talk.html        Conversation: hands-free voice chat with 4 natural voices
  study.html       Tool 2: Study Lab (quiz, flashcards, teach-back)
  progress.html    evidence: scores, questions asked, confusion list
  assets/          shared CSS + JS
src/worker.js      Cloudflare Worker: serves the site and the /api/* AI routes
wrangler.jsonc     Cloudflare config
```

## Deploy (GitHub → Cloudflare)

1. Push this folder to your `bmis235-html-4` GitHub repo.
2. Cloudflare dashboard → **Workers & Pages → Create → Import a repository** → pick `bmis235-html-4`.
   Leave the build command empty. The deploy command is `npx wrangler deploy` (the default).
3. You'll get a `https://bmis235-html-4.<you>.workers.dev` link that redeploys on every push.

That's enough for it to work: with no key, it uses **Cloudflare Workers AI** (free, built in).

### Optional: use Claude for better answers

Cloudflare → your Worker → **Settings → Variables and Secrets → Add** → type **Secret**:

| Name | Value |
|---|---|
| `ANTHROPIC_API_KEY` | your key from console.anthropic.com (you type it in, don't paste it into a chat) |
| `ACCESS_CODE` | *(optional)* a word classmates must enter, so strangers can't spend your credits |

When the key is set, the site switches to Claude (`claude-opus-5-5`) on its own. It can then read much longer documents.

## Notes
- Voices use Cloudflare Workers AI (Deepgram Aura-2 for speech, Whisper for speech-to-text when the browser can't do it). If those can't be reached, the site falls back to the browser's built-in voices.
- PDFs are read in the browser with pdf.js. Scanned image-only PDFs have no text, so paste the text instead.
- Links behind a login (Canvas etc.) can't be fetched. Download the file and upload it instead.
- Materials, chats, and progress are saved in the browser (localStorage) on each device.
