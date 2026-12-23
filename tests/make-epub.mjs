// Generates tests/fixtures/book.epub: two German chapters, a nav document and an
// image, which is enough to exercise parsing, sanitising, asset resolution and
// chapter navigation.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import JSZip from 'jszip';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHElEQVQI12P8//8/AzbABFfBxC4wUQsAAB1kBBUAAAAASUVORK5CYII=',
  'base64',
);

const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

const packageDoc = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:test-book-0001</dc:identifier>
    <dc:title>Test Buch</dc:title>
    <dc:creator>Autorin Beispiel</dc:creator>
    <dc:language>de</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="dot" href="images/dot.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="de">
<head><title>Inhalt</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <ol>
      <li><a href="text/ch1.xhtml">Kapitel Eins</a></li>
      <li><a href="text/ch2.xhtml">Kapitel Zwei</a></li>
    </ol>
  </nav>
</body>
</html>`;

const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="de">
<head><title>Kapitel Eins</title><style>body{color:red}</style></head>
<body>
  <h1>Kapitel Eins</h1>
  <p>Der schnelle braune Fuchs springt über den faulen Hund. Dies ist der erste Absatz eines Testbuches.</p>
  <p>Ein zweiter Absatz mit <em>hervorgehobenem</em> Text und einem <a href="ch2.xhtml">Verweis auf Kapitel zwei</a>.</p>
  <img src="../images/dot.png" alt="Punkt"/>
  <script>window.evil = true;</script>
</body>
</html>`;

const ch2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="de">
<head><title>Kapitel Zwei</title></head>
<body>
  <h1>Kapitel Zwei</h1>
  <p>Das ist das zweite Kapitel. Auch hier steht deutscher Text zum Lesen und Übersetzen.</p>
  <p>Ende des Testbuches.</p>
</body>
</html>`;

export async function createEpubFixture(target = join(process.cwd(), 'tests', 'fixtures', 'book.epub')) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', container);
  zip.file('OEBPS/content.opf', packageDoc);
  zip.file('OEBPS/nav.xhtml', nav);
  zip.file('OEBPS/text/ch1.xhtml', ch1);
  zip.file('OEBPS/text/ch2.xhtml', ch2);
  zip.file('OEBPS/images/dot.png', PNG);

  const buffer = await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/epub+zip' });
  await mkdir(dirname(resolve(target)), { recursive: true });
  await writeFile(target, buffer);
  return target;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createEpubFixture().then((path) => console.log(`wrote ${path}`));
}
