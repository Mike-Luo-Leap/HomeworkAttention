import { isHomeworkExpired } from "./homework-domain";
import { DEFAULT_TAG_COLOR } from "./settings-model";
import type { HomeworkItem, HomeworkTag, Settings } from "./types";
import { htmlEscape } from "./ui";
import { sanitizeRichHtml } from "./rich-text";

export async function createBoardPngBlob(
  settings: Settings,
  homework: Record<string, HomeworkItem>,
  viewingExpired: boolean,
): Promise<Blob> {
  const svg = new Blob([serializeBoardSvg(settings, homework, viewingExpired)], {
    type: "image/svg+xml;charset=utf-8",
  });
  const imageUrl = URL.createObjectURL(svg);
  try {
    const image = new Image();
    const imageLoaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("无法生成作业板图片"));
    });
    image.src = imageUrl;
    await imageLoaded;
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前环境不支持图片导出");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error("图片编码失败")), "image/png");
    });
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

function serializeBoardSvg(
  settings: Settings,
  homework: Record<string, HomeworkItem>,
  viewingExpired: boolean,
): string {
  const width = 720;
  const contentScale = settings.Pages.Basic.contentScale / 100;
  const padding = 16;
  const cardWidth = 280;
  const cardGap = 12;
  const cardInnerWidth = cardWidth - 30;
  const fontFamily = "Segoe UI, Noto Sans SC, Microsoft YaHei, sans-serif";
  const textCanvas = document.createElement("canvas");
  const measureContext = textCanvas.getContext("2d");
  if (!measureContext) throw new Error("当前环境不支持图片导出");

  type TextStyle = { bold: boolean; italic: boolean; underline: boolean; color: string };
  type TextRun = { text: string; style: TextStyle };
  type TextLine = TextRun[];
  const defaultTextStyle: TextStyle = {
    bold: false,
    italic: false,
    underline: false,
    color: "#000000",
  };
  const fontFor = (style: TextStyle, size: number): string => (
    `${style.italic ? "italic " : ""}${style.bold ? "700" : "400"} ${size}px ${fontFamily}`
  );
  const measureText = (text: string, style: TextStyle, size: number): number => {
    measureContext.font = fontFor(style, size);
    return measureContext.measureText(text).width;
  };
  const getTextLines = (html: string, maxWidth: number, size: number): TextLine[] => {
    const parsed = new DOMParser().parseFromString(sanitizeRichHtml(html), "text/html");
    const tokens: Array<TextRun | null> = [];
    const collect = (node: Node, style: TextStyle): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.textContent ?? "").replace(/\s+/g, " ");
        if (text) tokens.push({ text, style });
        return;
      }
      if (!(node instanceof HTMLElement)) return;
      if (node.tagName === "BR") {
        tokens.push(null);
        return;
      }
      const nextStyle = { ...style };
      if (node.tagName === "B" || node.tagName === "STRONG") nextStyle.bold = true;
      if (node.tagName === "I" || node.tagName === "EM") nextStyle.italic = true;
      if (node.tagName === "U") nextStyle.underline = true;
      if (node.tagName === "SPAN" && node.style.color) nextStyle.color = node.style.color;
      Array.from(node.childNodes).forEach((child) => collect(child, nextStyle));
    };
    Array.from(parsed.body.childNodes).forEach((node) => collect(node, defaultTextStyle));

    const lines: TextLine[] = [];
    let line: TextLine = [];
    let lineWidth = 0;
    const addCharacter = (character: string, style: TextStyle): void => {
      if (!lineWidth && character === " ") return;
      const characterWidth = measureText(character, style, size);
      if (lineWidth + characterWidth > maxWidth && line.length) {
        if (/[，。！？；：、）》】」』,.!?;:)\]}]/.test(character) && line.length) {
          const previous = line[line.length - 1];
          const previousCharacters = Array.from(previous.text);
          const movedCharacter = previousCharacters.pop();
          if (movedCharacter) {
            previous.text = previousCharacters.join("");
            if (!previous.text) line.pop();
            lineWidth -= measureText(movedCharacter, previous.style, size);
            lines.push(line);
            line = [{ text: movedCharacter, style: previous.style }];
            lineWidth = measureText(movedCharacter, previous.style, size);
          } else {
            lines.push(line);
            line = [];
            lineWidth = 0;
          }
        } else {
          lines.push(line);
          line = [];
          lineWidth = 0;
        }
        if (character === " ") return;
      }
      const previous = line[line.length - 1];
      if (previous
        && previous.style.bold === style.bold
        && previous.style.italic === style.italic
        && previous.style.underline === style.underline
        && previous.style.color === style.color) {
        previous.text += character;
      } else {
        line.push({ text: character, style });
      }
      lineWidth += characterWidth;
    };
    for (const token of tokens) {
      if (token === null) {
        lines.push(line);
        line = [];
        lineWidth = 0;
        continue;
      }
      for (const character of Array.from(token.text)) addCharacter(character, token.style);
    }
    if (line.length || !lines.length || tokens[tokens.length - 1] === null) lines.push(line);
    return lines;
  };
  const renderTextLines = (
    lines: TextLine[],
    x: number,
    top: number,
    size: number,
    lineHeight: number,
  ): string => lines.map((line, lineIndex) => {
    let textX = x;
    const baseline = top + lineIndex * lineHeight + size;
    return line.map((run) => {
      const runWidth = measureText(run.text, run.style, size);
      const markup = `<text x="${textX}" y="${baseline}" font-family="${fontFamily}" font-size="${size}" font-weight="${run.style.bold ? 700 : 400}" font-style="${run.style.italic ? "italic" : "normal"}" text-decoration="${run.style.underline ? "underline" : "none"}" fill="${htmlEscape(run.style.color)}" xml:space="preserve">${htmlEscape(run.text)}</text>`;
      textX += runWidth;
      return markup;
    }).join("");
  }).join("");
  const truncateText = (text: string, maxWidth: number, style: TextStyle, size: number): string => {
    if (measureText(text, style, size) <= maxWidth) return text;
    let shortened = "";
    for (const character of Array.from(text)) {
      if (measureText(`${shortened}${character}…`, style, size) > maxWidth) break;
      shortened += character;
    }
    return `${shortened}…`;
  };
  const blendWithWhite = (hex: string, amount: number): string => {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return `#${channels.map((channel) => (
      Math.round(channel * amount + 255 * (1 - amount)).toString(16).padStart(2, "0")
    )).join("")}`;
  };
  const validColor = (color: string): string => (
    /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_TAG_COLOR
  );

  const boardGroups = settings.Pages.Subjects.items
    .map((subject) => ({
      subject,
      items: Object.values(homework).filter((item) => (
        item.SubjectId === subject.Id && isHomeworkExpired(item) === viewingExpired
      )),
    }))
    .filter(({ items }) => items.length);
  const contentFontSize = 18 * contentScale;
  const contentLineHeight = contentFontSize * 1.5;
  const countFontSize = 11 * contentScale;
  const dueFontSize = 11 * contentScale;
  const tagFontSize = 12 * contentScale;
  const tagLineHeight = tagFontSize * 1.3;
  const tagPaddingX = 12 * contentScale;
  const tagPaddingY = 3 * contentScale;
  const tagMinHeight = 26 * contentScale;
  const tagGap = 6 * contentScale;
  const tagRowGap = 5 * contentScale;
  const cardMarkup = boardGroups.map(({ subject, items }) => {
    const itemLayouts = items.map((item) => {
      const lines = getTextLines(item.ContentHtml, cardInnerWidth - 20, contentFontSize);
      const tagRows: Array<Array<{ tag: HomeworkTag; width: number; height: number; lines: TextLine[] }>> = [];
      const tagRowHeights: number[] = [];
      let tagRow: Array<{ tag: HomeworkTag; width: number; height: number; lines: TextLine[] }> = [];
      let tagRowWidth = 0;
      const addTagRow = (): void => {
        tagRows.push(tagRow);
        tagRowHeights.push(Math.max(...tagRow.map(({ height }) => height)));
        tagRow = [];
        tagRowWidth = 0;
      };
      for (const tagId of item.Tags ?? []) {
        const tag = settings.Pages.Tags.items.find((candidate) => candidate.Id === tagId);
        if (!tag) continue;
        const tagWidth = Math.min(cardInnerWidth, measureText(tag.Name, defaultTextStyle, tagFontSize) + tagPaddingX * 2 + 2);
        const tagLines = getTextLines(htmlEscape(tag.Name), tagWidth - tagPaddingX * 2 - 2, tagFontSize);
        const tagHeight = Math.max(tagMinHeight, tagLines.length * tagLineHeight + tagPaddingY * 2 + 2);
        if (tagRow.length && tagRowWidth + tagGap + tagWidth > cardInnerWidth) {
          addTagRow();
        }
        tagRow.push({ tag, width: tagWidth, height: tagHeight, lines: tagLines });
        tagRowWidth += (tagRow.length > 1 ? tagGap : 0) + tagWidth;
      }
      if (tagRow.length) addTagRow();
      const textHeight = Math.max(1, lines.length) * contentLineHeight;
      const tagHeight = tagRowHeights.reduce((total, height) => total + height, 0)
        + Math.max(0, tagRows.length - 1) * tagRowGap
        + (tagRows.length ? tagRowGap : 0);
      return {
        lines,
        tagRows,
        tagRowHeights,
        textHeight,
        height: textHeight + tagHeight,
      };
    });
    const previewHeight = Math.max(
      38,
      itemLayouts.reduce((total, item) => total + item.height, 0) + Math.max(0, itemLayouts.length - 1) * 3,
    );
    const headingFontSize = 18 * contentScale;
    const headingHeight = Math.max(22, headingFontSize * 1.25);
    const dueLineHeight = dueFontSize * 1.3;
    const hideDueDate = settings.Pages.Basic.hideDueDate;
    const height = Math.max(
      hideDueDate ? 108 : 128,
      14 + headingHeight + 8 + previewHeight + (hideDueDate ? 12 : 8 + 5 + 1 + dueLineHeight + 12) + 2,
    );
    const titleStyle: TextStyle = { ...defaultTextStyle, bold: true, color: "#263746" };
    const titleMaxWidth = cardWidth - 30 - measureText(`${items.length} 条作业`, defaultTextStyle, countFontSize) - 8 - 16;
    const title = truncateText(subject.Name, titleMaxWidth, titleStyle, headingFontSize);
    const count = `${items.length} 条作业`;
    const previewTop = 14 + headingHeight + 8;
    let itemTop = previewTop;
    const itemMarkup = itemLayouts.map(({ lines, tagRows, tagRowHeights, textHeight, height: itemHeight }) => {
      const textX = 36;
      let markup = `<text x="17" y="${itemTop + contentFontSize}" font-family="${fontFamily}" font-size="${20 * contentScale}" fill="#000000">·</text>`;
      markup += renderTextLines(lines, textX, itemTop, contentFontSize, contentLineHeight);
      let tagTop = itemTop + textHeight + (tagRows.length ? tagRowGap : 0);
      for (const [rowIndex, row] of tagRows.entries()) {
        let tagX = 15;
        for (const { tag, width: tagWidth, height: tagHeight, lines: tagLines } of row) {
          const color = validColor(tag.Color);
          const textBlockHeight = tagLines.length * tagLineHeight;
          const textTop = tagTop + (tagHeight - textBlockHeight) / 2;
          markup += `<rect x="${tagX}" y="${tagTop}" width="${tagWidth}" height="${tagHeight}" rx="${tagHeight / 2}" fill="${blendWithWhite(color, 0.13)}" stroke="${blendWithWhite(color, 0.52)}"/>`;
          tagLines.forEach((line, lineIndex) => {
            const lineWidth = line.reduce((total, run) => total + measureText(run.text, run.style, tagFontSize), 0);
            const coloredLine = line.map((run) => ({
              ...run,
              style: { ...run.style, color },
            }));
            markup += renderTextLines(
              [coloredLine],
              tagX + (tagWidth - lineWidth) / 2,
              textTop + lineIndex * tagLineHeight,
              tagFontSize,
              tagLineHeight,
            );
          });
          tagX += tagWidth + tagGap;
        }
        tagTop += tagRowHeights[rowIndex] + tagRowGap;
      }
      itemTop += itemHeight + 3;
      return markup;
    }).join("");
    const dueLineY = height - 12 - dueLineHeight - 5 - 1;
    const dueBaseline = height - 12 - (dueLineHeight - dueFontSize) / 2;
    const dueMarkup = hideDueDate
      ? ""
      : `<line x1="15" y1="${dueLineY}" x2="${cardWidth - 15}" y2="${dueLineY}" stroke="#edf0f2"/><text x="15" y="${dueBaseline}" font-family="${fontFamily}" font-size="${dueFontSize}" fill="#86939d">过期时间 · ${htmlEscape(items[0].DueAt)}</text>`;
    const markup = `<g transform="translate(0 0)"><rect width="${cardWidth}" height="${height}" rx="7" fill="#ffffff" stroke="#b6c8d6"/><text x="15" y="${14 + headingFontSize}" font-family="${fontFamily}" font-size="${headingFontSize}" font-weight="650" fill="#263746">${htmlEscape(title)}</text><text x="${cardWidth - 15}" y="${14 + countFontSize}" text-anchor="end" font-family="${fontFamily}" font-size="${countFontSize}" fill="#798895">${htmlEscape(count)}</text>${itemMarkup}${dueMarkup}</g>`;
    return { markup, height };
  });

  const columns = Math.max(1, Math.floor((width - padding * 2 + cardGap) / (cardWidth + cardGap)));
  let contentTop = 42 + 15;
  let gridMarkup = "";
  if (viewingExpired) {
    contentTop += 30;
    gridMarkup += `<text x="${padding}" y="${42 + 15 + 18}" font-family="${fontFamily}" font-size="18" font-weight="600" fill="#17212b">过期作业</text>`;
  }
  let contentHeight = 160;
  if (cardMarkup.length) {
    // Stack cards independently in each column so a shorter card does not
    // leave a blank gap above the next card in its column.
    const columnTops = Array.from({ length: columns }, () => contentTop);
    cardMarkup.forEach((card, index) => {
      const column = index % columns;
      const x = padding + column * (cardWidth + cardGap);
      gridMarkup += `<g transform="translate(${x} ${columnTops[column]})">${card.markup}</g>`;
      columnTops[column] += card.height + cardGap;
    });
    contentHeight = Math.max(...columnTops) - contentTop - cardGap;
  } else {
    const emptyTitle = viewingExpired ? "没有过期作业" : "还没有作业";
    const emptyDescription = viewingExpired ? "过期作业会在这里保留一天。" : "点击底部“布置”给科目添加作业。";
    const centerX = width / 2;
    const centerY = contentTop + 80;
    gridMarkup += `<circle cx="${centerX}" cy="${centerY - 28}" r="19" fill="#ffffff" stroke="#e2e5e7"/><text x="${centerX}" y="${centerY - 23}" text-anchor="middle" font-family="${fontFamily}" font-size="20" fill="${settings.Pages.Basic.themeTop}">⌖</text><text x="${centerX}" y="${centerY + 8}" text-anchor="middle" font-family="${fontFamily}" font-size="17" font-weight="600" fill="#293238">${htmlEscape(emptyTitle)}</text><text x="${centerX}" y="${centerY + 34}" text-anchor="middle" font-family="${fontFamily}" font-size="12" fill="#687078">${htmlEscape(emptyDescription)}</text>`;
  }
  const height = Math.ceil(contentTop + contentHeight + 20 + 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${settings.Pages.Basic.themeBottom}"/><rect width="${width}" height="42" fill="${settings.Pages.Basic.themeTop}"/><text x="13" y="27" font-family="${fontFamily}" font-size="17" font-weight="700" fill="#ffffff">${htmlEscape(settings.Pages.Basic.windowTitle)}</text>${gridMarkup}<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" fill="none" stroke="#d4e0e5"/></svg>`;
}
