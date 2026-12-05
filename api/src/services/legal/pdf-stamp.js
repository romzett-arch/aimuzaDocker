// Places the seal and the facsimile on pages of an existing PDF. The document is not made anew: the images are
// appended to the pages in the orientation each page is displayed with, so its text stays where it was.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPageLeaf, PDFRawStream, degrees } from 'pdf-lib';
import { encrypted, guardContents, guardObjectStreams, refuse } from './pdf-guard.js';

const POINTS = 72 / 25.4;

// A valid electronic signature on the document makes any change to the file a reason to doubt it.
function signed(context, catalog) {
  const form = catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const queue = form ? [...(form.lookupMaybe(PDFName.of('Fields'), PDFArray)?.asArray() ?? [])] : [];
  for (const entry of queue) {
    const field = context.lookup(entry);
    if (!(field instanceof PDFDict)) continue;
    queue.push(...(field.lookupMaybe(PDFName.of('Kids'), PDFArray)?.asArray() ?? []));
    const inherited = name => {
      for (let node = field; node instanceof PDFDict; node = context.lookup(node.get(PDFName.of('Parent')))) {
        const value = node.get(PDFName.of(name));
        if (value) return value;
      }
    };
    const value = inherited('V');
    if (`${inherited('FT')}` === '/Sig' && value && `${value}` !== 'null') return true;
  }
  return !!catalog.lookupMaybe(PDFName.of('Perms'), PDFDict)?.has(PDFName.of('DocMDP'));
}

// The raw streams behind the content of a page. They are read before the page is touched: touching it decodes them.
function contents(context, value) {
  const items = value instanceof PDFArray ? value.asArray() : value ? [value] : [];
  return items.map(item => context.lookup(item)).filter(stream => stream instanceof PDFRawStream).map(stream => {
    const filter = stream.dict.get(PDFName.of('Filter'));
    return { bytes: stream.contents, filters: (filter instanceof PDFArray ? filter.asArray() : filter ? [filter] : []).map(name => `${name}`.slice(1)) };
  });
}

// A page may measure itself in a unit larger than a point, as a drawing does; every viewer shows it that much
// larger. Anything else in that place means the page uses points.
function unit(page) {
  const value = page.doc.context.lookup(page.node.get(PDFName.of('UserUnit')));
  if (value instanceof PDFNumber) {
    try {
      const number = value.asNumber();
      if (number > 0) return number;
    } catch {
      // A number that does not read as one is not a unit either.
    }
  }
  return 1;
}

// Where the lower-left corner of the image goes in the coordinates of the page, and how much the image must be
// turned there to stand upright on the displayed page. A mark is given in millimetres from the top-left corner of
// the page as it is displayed; the page may be turned by the file, and its visible area may start anywhere.
function placement(page, mark) {
  const box = page.getCropBox(), turn = ((page.getRotation().angle % 360) + 360) % 360, points = POINTS / unit(page);
  const width = mark.width * points, height = mark.height * points, x = mark.x * points, y = mark.y * points;
  const sideways = turn === 90 || turn === 270;
  const shown = { width: (sideways ? box.height : box.width), height: (sideways ? box.width : box.height) };
  // A point of slack absorbs the rounding of millimetres to page units. A mark without a finite place is not on
  // the page either; it is refused here, before it could reach the file.
  if (![x, y, width, height].every(Number.isFinite) || x < -1 || y < -1 || x + width > shown.width + 1 || y + height > shown.height + 1) refuse('MARK_OUTSIDE');
  const [dx, dy, angle] = {
    0: [x, shown.height - y - height, 0],
    90: [y + height, x, 90],
    180: [shown.width - x, y + height, 180],
    270: [shown.width - y - height, shown.height - x, 270],
  }[turn];
  return { x: box.x + dx, y: box.y + dy, width, height, rotate: degrees(angle) };
}

// Everything this module refuses on its own keeps its name; any other failure means the file is unusable.
const refusals = new Set(['PDF_ENCRYPTED', 'PDF_SIGNED', 'PDF_FILTER', 'PDF_COMPRESSED', 'PAGE_RANGE', 'MARK_OUTSIDE']);

export async function stampPdf(source, images, marks) {
  try {
    if (encrypted(source)) refuse('PDF_ENCRYPTED');
    guardObjectStreams(source);
    const doc = await PDFDocument.load(source, { updateMetadata: false });
    if (signed(doc.context, doc.catalog)) refuse('PDF_SIGNED');
    const leaves = [];
    doc.catalog.Pages().traverse(node => { if (node instanceof PDFPageLeaf) leaves.push(node); });
    const decoded = [];
    for (const page of new Set(marks.map(mark => mark.page))) {
      if (!leaves[page - 1]) refuse('PAGE_RANGE');
      decoded.push(...contents(doc.context, leaves[page - 1].Contents()));
    }
    guardContents(decoded);
    const embedded = {};
    for (const [kind, image] of Object.entries(images)) if (image) embedded[kind] = await doc.embedPng(image.bytes);
    for (const mark of marks) {
      const page = doc.getPage(mark.page - 1);
      page.drawImage(embedded[mark.kind], placement(page, mark));
    }
    // Object streams would be read by fewer programs than the plain cross-reference table every PDF reader knows.
    return await doc.save({ useObjectStreams: false });
  } catch (error) {
    // The errors of the library cannot be recognised by their class; the one about a password is known by its words.
    refuse(/is encrypted/.test(error.message) ? 'PDF_ENCRYPTED' : refusals.has(error.code) ? error.code : 'PDF_INVALID');
  }
}
