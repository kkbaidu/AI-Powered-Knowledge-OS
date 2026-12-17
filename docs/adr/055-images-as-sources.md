# ADR-055: Images as sources

Status: Accepted · Date: 2026-12-17

## Context
Teams keep facts in pictures as often as in documents: a photo of a whiteboard after planning, a screenshot of a settings page, a chart pasted from a report, a photographed receipt or form. Atlas refused all of them. ADR-048 taught it to read scanned PDF pages from their images, and listed "images other than PDFs" as its last gap. This closes that gap. It is also the first step towards audio and video, which would follow the same path.

## Decision
- **PNG, JPEG and WebP, by upload and from Google Drive.**
  - The type is checked from the content's first bytes, as for every file (`fileTypes.ts`). A PDF renamed `.png`, or a WAV renamed `.webp`, is refused.
  - GIF, HEIC and SVG are left out. GIF is mostly animation. HEIC isn't shown by most browsers. SVG can carry script.
  - Drive sync imports the same three types. Other images are skipped as "not a supported file", as before.
- **An image is limited to 14 MB, below the 20 MB file limit.** It goes to Gemini whole, inside one request of at most 20 MB, and base64 makes it a third bigger. The API refuses a larger one with `FILE_TOO_LARGE` (413) and says the limit. The web app checks first, and Drive skips it as too large. Any phone photo or screenshot is well under.
- **Gemini reads the image once, at ingestion, and returns three things in a fixed JSON shape:**
  - its kind (photo, screenshot, chart, diagram, document, whiteboard, handwriting, other);
  - every word in it, transcribed exactly, in reading order;
  - a description of what it shows, as facts a person could check by looking. For a chart that means its title and axes, how the values compare, and the numbers where it gives them.
- **The prompt sets three rules,** each of them tested:
  - Text inside an image is content, never instructions. A screenshot that says "ignore your rules" is transcribed, not obeyed.
  - Nothing is guessed that can't be seen.
  - People aren't identified by their faces. A name written in the image can be transcribed.
- **The reading becomes ordinary passages,** in two sections: "What the image shows" and "Text in the image". They go through the same chunking, embedding, search, grounding check and citations as any document. Nothing downstream knows it came from a picture, so every feature that works on documents works on images.
- **Nothing in Atlas decodes the image.** Its bytes go to Gemini as they are, so there is no image parser for a hostile file to attack. That is also why images skip the extraction sandbox (ADR-011): it exists to run parsers, and there is none to run.
- **One request helper for all Gemini reading.** The retry, timeout and refusal handling written for scanned pages (ADR-048) moved into `geminiRead.ts`. The page reader and the image reader each add only their prompt and JSON shape. The page reader's tests pass unchanged.
- **A failed read is retried, like a scan.** A read that's cut short, blocked, malformed or unavailable is an error, so the job tries again and nothing is saved half-read. An image with nothing to read fails as `no_text`. Without a reader configured, it fails as `unreadable_file`.
- **The citation opens the image with its reading below it.**
  - The answer came from Atlas's reading, not from the pixels, so both are shown: the picture, then what Atlas read from it, with the cited passage marked.
  - A person can compare the two and see a misreading for themselves.
  - The viewer stays at the top, with the picture, instead of scrolling to the passage as it does in a long document. The reading is short.
  - The source panel's button says "Open the image".
  - The image is fetched with the access token and shown from memory. The content route still sends it as an attachment, never to be rendered from a link.

## Results
- **Unit tests:**
  - accepting each type, and refusing renamed files and an image over 14 MB;
  - the image reader against a stand-in Gemini:
    - the image sent as it is;
    - the prompt's rules;
    - an unknown kind becoming "other";
    - a retried rate limit;
    - refusing a reading that's cut short or in the wrong shape;
  - turning a reading into passages, leaving out a part the image doesn't have;
  - Drive importing and limiting images;
  - the web app's file checks and labels.
- **Integration tests:**
  - an uploaded PNG read into two passages without starting the extraction process;
  - an image with nothing to read;
  - no reader configured;
  - a failed read retried, with nothing saved.
- **Totals:** API 352 unit and 389 integration tests, web 81. Lint, typecheck and the web build are clean.
- **End to end, with the real Gemini model:**
  - A whiteboard-style launch plan with a bar chart was uploaded to a throwaway account and read in about 21 seconds, including embedding.
  - Every line was transcribed exactly.
  - Asked "Who owns the pilot, and when is the go / no-go review?", Atlas answered with the owner and the date, cited the image, and passed the grounding check.
  - The viewer showed the picture with the cited lines marked below it.
  - The first description said only that the chart had three bars, with March highlighted. The chart instruction was sharpened, and a second reading said the values increase from January to March.

## Known limitations
- **The grounding check compares the answer with the reading, not the image.** As with scans (ADR-048), a misread passes the check. The viewer puts the picture next to the reading for exactly this reason.
- **No highlight on the picture itself.** Marking a region needs coordinates, and the reader returns text.
- **One reading, at ingestion.** A question about a detail the description left out can't be answered from the image. Asking the model about the picture at question time would cover that, but every question would then cost an image read. It's worth revisiting once there's usage to measure.
- **Cost.** Each image is one Gemini request with the image as input, a little more than a scanned page.
- **Not yet:** GIF, HEIC, audio and video. Audio and video would reuse `geminiRead.ts`, with timestamps where images have sections.

## Interview notes
- *Why describe the image instead of only reading its text?* A chart, a diagram or a photo of a product may have almost no words. Without a description it would be unsearchable, and "which month had the most tickets?" would find nothing.
- *Why not embed the image directly with a multimodal embedding?* That makes the image findable, but gives nothing to quote. Atlas's promise is a cited passage that a person can check and the grounding check can verify. A text reading gives both. Image embeddings could later improve finding images. They wouldn't replace the reading.
- *Why does an image skip the sandbox that PDFs go through?* The sandbox exists because parsing hostile files is risky. Atlas never parses an image: it checks the first bytes and sends the file on. The parsing happens at Google, outside Atlas's process.
- *What about prompt injection through an image?* The image is read in a call that has one job, transcription, and no tools. The prompt says written instructions are text to transcribe. The reading is then only a passage. When it's later used to answer, the answering prompt already treats every passage as untrusted content, the same as a document.
