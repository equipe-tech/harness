export const pdfWithPages = (count: number) =>
  new TextEncoder().encode(
    [
      '%PDF-1.7',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      `2 0 obj << /Type /Pages /Count ${count} >> endobj`,
      ...Array.from(
        { length: count },
        (_, index) => `${index + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`,
      ),
      '%%EOF',
    ].join('\n'),
  )
