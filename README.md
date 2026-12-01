# PDF Editor

A PDF editor that runs entirely in the browser. Files are opened, edited and saved on your own machine and are never uploaded.

## Features

- Edit existing text: the original words are removed from the file and the replacement is written in the document's own font where possible.
- Add text, freehand drawing, highlights, rectangles, ellipses, lines, arrows and images.
- Whiteout that removes the text, images and graphics underneath instead of only hiding them.
- Rotate, reorder, duplicate and delete pages, insert blank pages, and merge another PDF.
- Undo and redo.

## Run locally

Needs [Node.js](https://nodejs.org) only to serve the files.

```
npm start
```

Then open http://localhost:5173. On Windows you can double-click `start.bat` instead.

## Libraries

The app uses [pdf.js](https://github.com/mozilla/pdf.js) to display pages and [pdf-lib](https://github.com/Hopding/pdf-lib) with [fontkit](https://github.com/Hopding/fontkit) to write them. Copies are kept in `vendor/` so the site works as plain static files. To refresh them after updating the packages:

```
npm install
npm run vendor
```

## Limits

- Password-protected PDFs are not supported.
- Fillable form fields and bookmarks may not survive saving.
- Reading installed fonts (used for letters missing from a document's embedded font) works in Chrome and Edge only.

## Licence

MIT, see [LICENSE](LICENSE). The bundled libraries in `vendor/` keep their own licences, included alongside them.
