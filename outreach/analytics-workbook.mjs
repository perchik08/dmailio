import ExcelJS from "exceljs";

export async function analyticsWorkbook({ daily, steps }, campaignName) {
  const book = new ExcelJS.Workbook();
  book.creator = "Dmailio";
  book.title = "Аналитика · " + campaignName;
  function sheet(name, columns) {
    const ws = book.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    ws.columns = columns.map(([key, header, width]) => ({
      key,
      header,
      width,
    }));
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: "FFFFFFFF" } };
    header.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF444CD6" },
    };
    header.height = 22;
    ws.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: columns.length },
    };
    return ws;
  }
  const measures = [
    ["sent", "Отправлено", 16],
    ["opens", "Открытия", 16],
    ["replies", "Ответы", 16],
    ["clicks", "Переходы", 16],
    ["bounces", "Недоставки", 16],
  ];
  const dates = sheet("По дням", [
    ["date", "Дата (UTC)", 18],
    ...measures,
    ["errors", "Ошибки", 16],
  ]);
  dates.getColumn("date").numFmt = "dd.mm.yyyy";
  dates.addRows(
    daily.map((row) => ({ ...row, date: new Date(row.date + "T00:00:00Z") })),
  );
  const sequence = sheet("Результаты шагов", [
    ["step", "Шаг (за всё время)", 24],
    ...measures,
  ]);
  sequence.addRows(
    steps.map((row) => ({ ...row, step: "Письмо " + row.step })),
  );
  return book.xlsx.writeBuffer();
}
