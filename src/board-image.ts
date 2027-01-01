import { isHomeworkExpired } from "./homework-domain";
import { DEFAULT_TAG_COLOR } from "./settings-model";
import type { HomeworkItem, HomeworkTag, Settings, Subject } from "./types";
import { htmlEscape } from "./ui";
import { sanitizeRichHtml } from "./rich-text";

export async function createBoardPngBlob(
  settings: Settings,
  homework: Record<string, HomeworkItem>,
  viewingExpired: boolean,
  selectedExpiredDate?: string,
): Promise<Blob> {
  const svg = new Blob([serializeBoardSvg(settings, homework, { viewingExpired, selectedExpiredDate })], {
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

function formatTitleDate(date = new Date()): string {
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][date.getDay()];
  return `${date.getMonth() + 1}/${date.getDate()} 周${weekday}`;
}

export function serializeBoardSvg(
  settings: Settings,
  homework: Record<string, HomeworkItem>,
  options: { viewingExpired: boolean; selectedExpiredDate?: string; showTodayOnly?: boolean },
): string {
  const maxWidth = 720;
  const showExpired = options.showTodayOnly === true ? false : options.viewingExpired;
  const selectedExpiredDate = options.selectedExpiredDate ?? "";
  const scaleSetting = settings.Pages.Basic.contentScale;
  const contentScale = scaleSetting / 100;
  const cardScale = scaleSetting / 110;
  const padding = 16;
  const baseCardWidth = 280 * cardScale;
  const cardWidth = baseCardWidth;
  const cardGap = 12 * cardScale;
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
      items: Object.values(homework).filter((item) => {
        if (item.SubjectId !== subject.Id) return false;
        const expired = isHomeworkExpired(item);
        return showExpired ? expired && item.DueAt === selectedExpiredDate : !expired;
      }),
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
  const headingFontSize = 18 * contentScale;
  const headingHeight = Math.max(22, headingFontSize * 1.25);
  const dueLineHeight = dueFontSize * 1.3;
  const hideDueDate = settings.Pages.Basic.hideDueDate;
  const showCount = !settings.Pages.Basic.hideHomeworkCount;
  const titleStyle: TextStyle = { ...defaultTextStyle, bold: true, color: "#263746" };
  type BoardGroup = { subject: Subject; items: HomeworkItem[] };

  const buildCardLayout = (group: BoardGroup, targetWidth: number, forcedHeight = 0): {
    markup: string;
    height: number;
    naturalHeight: number;
  } => {
    const { subject, items } = group;
    const innerWidth = targetWidth - 30;
    const previewBodyWidth = innerWidth - 20;
    const itemLayouts = items.map((item) => {
      const lines = getTextLines(item.ContentHtml, previewBodyWidth, contentFontSize);
      type FlowTag = {
        tag: HomeworkTag;
        width: number;
        height: number;
        lines: TextLine[];
        x: number;
      };
      type FlowRow = { top: number; height: number; tags: FlowTag[] };
      const resolvedTags: FlowTag[] = [];
      for (const tagId of item.Tags ?? []) {
        const tag = settings.Pages.Tags.items.find((candidate) => candidate.Id === tagId);
        if (!tag) continue;
        const tagWidth = Math.min(previewBodyWidth, measureText(tag.Name, defaultTextStyle, tagFontSize) + tagPaddingX * 2 + 2);
        const tagLines = getTextLines(htmlEscape(tag.Name), tagWidth - tagPaddingX * 2 - 2, tagFontSize);
        const tagHeight = Math.max(tagMinHeight, tagLines.length * tagLineHeight + tagPaddingY * 2 + 2);
        resolvedTags.push({ tag, width: tagWidth, height: tagHeight, lines: tagLines, x: 0 });
      }
      const lastLine = lines[lines.length - 1] ?? [];
      let lastLineWidth = 0;
      for (const run of lastLine) {
        lastLineWidth += measureText(run.text, run.style, contentFontSize);
      }
      const tagRows: FlowRow[] = [];
      let currentRow: FlowRow = {
        top: Math.max(0, lines.length - 1) * contentLineHeight,
        height: contentLineHeight,
        tags: [],
      };
      let rowUsedWidth = lastLineWidth;
      if (resolvedTags.length) {
        const totalTagWidth = resolvedTags.reduce((total, tag) => total + tag.width, 0)
          + Math.max(0, resolvedTags.length - 1) * tagGap;
        const groupWidth = Math.min(previewBodyWidth, totalTagWidth);
        if (rowUsedWidth > 0 && rowUsedWidth + tagGap + groupWidth > previewBodyWidth) {
          currentRow.height = Math.max(currentRow.height, ...currentRow.tags.map(({ height }) => height));
          tagRows.push(currentRow);
          currentRow = {
            top: currentRow.top + currentRow.height,
            height: contentLineHeight,
            tags: [],
          };
          rowUsedWidth = 0;
        }
      }
      for (const tag of resolvedTags) {
        if (rowUsedWidth > 0 && rowUsedWidth + tagGap + tag.width > previewBodyWidth) {
          currentRow.height = Math.max(currentRow.height, ...currentRow.tags.map(({ height }) => height));
          tagRows.push(currentRow);
          currentRow = {
            top: currentRow.top + currentRow.height,
            height: contentLineHeight,
            tags: [],
          };
          rowUsedWidth = 0;
        }
        const offsetX = rowUsedWidth > 0 ? rowUsedWidth + tagGap : 0;
        currentRow.tags.push({ ...tag, x: offsetX });
        currentRow.height = Math.max(currentRow.height, tag.height);
        rowUsedWidth = offsetX + tag.width;
      }
      if (currentRow.tags.length) {
        currentRow.height = Math.max(currentRow.height, ...currentRow.tags.map(({ height }) => height));
        tagRows.push(currentRow);
      }
      return {
        lines,
        tagRows,
        height: currentRow.top + currentRow.height,
      };
    });
    const previewHeight = itemLayouts.reduce((total, item) => total + item.height, 0)
      + Math.max(0, itemLayouts.length - 1) * 3;
    const naturalHeight = 15 + headingHeight + 8 + previewHeight
      + (hideDueDate ? 12 : 8 + 5 + 1 + dueLineHeight + 12) + 2;
    const height = Math.max(naturalHeight, forcedHeight);
    const count = `${items.length} 条作业`;
    const countWidth = showCount ? measureText(count, defaultTextStyle, countFontSize) : 0;
    const titleMaxWidth = Math.max(20, targetWidth - 30 - countWidth - (showCount ? 8 : 0) - 16);
    const title = truncateText(subject.Name, titleMaxWidth, titleStyle, headingFontSize);
    const previewTop = 15 + headingHeight + 8;
    let itemTop = previewTop;
    const itemMarkup = itemLayouts.map(({ lines, tagRows, height: itemHeight }) => {
      const textX = 36;
      const dotBaseline = itemTop + contentFontSize - contentScale / 2;
      let markup = `<text x="17" y="${dotBaseline}" font-family="${fontFamily}" font-size="${20 * contentScale}" fill="#000000">·</text>`;
      markup += renderTextLines(lines, textX, itemTop, contentFontSize, contentLineHeight);
      for (const row of tagRows) {
        const tagRowTop = itemTop + row.top;
        for (const { tag, x, width: tagWidth, height: tagHeight, lines: tagLines } of row.tags) {
          const tagX = textX + x;
          const tagTop = tagRowTop + (row.height - tagHeight) / 2;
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
        }
      }
      itemTop += itemHeight + 3;
      return markup;
    }).join("");
    const dueLineY = height - 12 - dueLineHeight - 5 - 1;
    const dueBaseline = height - 12 - (dueLineHeight - dueFontSize) / 2;
    const dueMarkup = hideDueDate
      ? ""
      : `<line x1="15" y1="${dueLineY}" x2="${targetWidth - 15}" y2="${dueLineY}" stroke="#edf0f2"/><text x="15" y="${dueBaseline}" font-family="${fontFamily}" font-size="${dueFontSize}" fill="#86939d">过期时间 · ${htmlEscape(items[0].DueAt)}</text>`;
    const countMarkup = showCount
      ? `<text x="${targetWidth - 15}" y="${15 + countFontSize}" text-anchor="end" font-family="${fontFamily}" font-size="${countFontSize}" fill="#798895">${htmlEscape(count)}</text>`
      : "";
    const markup = `<g transform="translate(0 0)"><rect width="${targetWidth}" height="${height}" rx="7" fill="#ffffff" stroke="#b6c8d6"/><text x="15" y="${15 + headingFontSize}" font-family="${fontFamily}" font-size="${headingFontSize}" font-weight="650" fill="#263746">${htmlEscape(title)}</text>${countMarkup}${itemMarkup}${dueMarkup}</g>`;
    return { markup, height, naturalHeight };
  };

  let contentTop = 42 + 15;
  let gridMarkup = "";
  if (showExpired) {
    contentTop += 30;
    gridMarkup += `<text x="${padding}" y="${42 + 15 + 18}" font-family="${fontFamily}" font-size="18" font-weight="600" fill="#17212b">过期作业</text>`;
  }

  let width = padding * 2 + cardWidth;
  let contentHeight = 160;
  const maxColumns = Math.min(2, Math.max(1, Math.floor((maxWidth - padding * 2 + cardGap) / (cardWidth + cardGap))));
  const columns = boardGroups.length ? Math.min(maxColumns, boardGroups.length) : maxColumns;
  width = padding * 2 + columns * cardWidth + Math.max(0, columns - 1) * cardGap;
  if (boardGroups.length) {
    const cardLayouts = boardGroups.map((group) => buildCardLayout(group, cardWidth));
    // Read cards top-to-bottom, then left-to-right: each column receives a
    // contiguous slice of the card list. Choose the slices so the tallest
    // column (and thus the difference between columns) is as small as possible.
    const splitIntoColumns = (heights: number[], columnCount: number): number[][] => {
      const count = heights.length;
      if (!count) return [];
      if (columnCount <= 1 || count === 1) {
        return [Array.from({ length: count }, (_, index) => index)];
      }
      const used = Math.min(columnCount, count);
      const stackHeight = (start: number, end: number): number => {
        let total = 0;
        for (let index = start; index < end; index += 1) {
          total += heights[index] + (index > start ? cardGap : 0);
        }
        return total;
      };
      const best: { maxHeight: number; previous: number }[][] = [];
      for (let cols = 0; cols <= used; cols += 1) {
        best.push(Array.from({ length: count + 1 }, () => ({ maxHeight: Infinity, previous: 0 })));
      }
      best[0][0].maxHeight = 0;
      for (let cols = 1; cols <= used; cols += 1) {
        for (let end = cols; end <= count; end += 1) {
          for (let start = cols - 1; start < end; start += 1) {
            const previousMax = best[cols - 1][start].maxHeight;
            if (!Number.isFinite(previousMax)) continue;
            const maxHeight = Math.max(previousMax, stackHeight(start, end));
            const current = best[cols][end];
            // On equal column heights, put more cards in the left column so the
            // right column holds fewer cards.
            if (
              maxHeight < current.maxHeight - 0.001
              || (Math.abs(maxHeight - current.maxHeight) <= 0.001 && start > current.previous)
            ) {
              current.maxHeight = maxHeight;
              current.previous = start;
            }
          }
        }
      }
      const groups: number[][] = [];
      let end = count;
      for (let cols = used; cols >= 1; cols -= 1) {
        const start = best[cols][end].previous;
        groups.unshift(Array.from({ length: end - start }, (_, offset) => start + offset));
        end = start;
      }
      return groups;
    };
    // Stack cards independently in each column so a shorter card does not
    // leave a blank gap above the next card in its column.
    const columnCards = splitIntoColumns(cardLayouts.map((card) => card.height), columns);
    const columnTops = columnCards.map(() => contentTop);
    columnCards.forEach((indices, column) => {
      const x = padding + column * (cardWidth + cardGap);
      for (const index of indices) {
        const card = cardLayouts[index];
        gridMarkup += `<g transform="translate(${x} ${columnTops[column]})">${card.markup}</g>`;
        columnTops[column] += card.height + cardGap;
      }
    });
    contentHeight = Math.max(...columnTops) - contentTop - cardGap;
  }
  if (!boardGroups.length) {
    const emptyTitle = showExpired ? "没有过期作业" : "还没有作业";
    const emptyDescription = showExpired ? "过期作业会在这里保留一天。" : "点击底部“布置”给科目添加作业。";
    const centerX = width / 2;
    const centerY = contentTop + 80;
    const themeTop = settings.Pages.Basic.themeTop;
    gridMarkup += `<circle cx="${centerX}" cy="${centerY - 28}" r="19" fill="#ffffff" stroke="#d7e5ef"/><text x="${centerX}" y="${centerY - 23}" text-anchor="middle" font-family="${fontFamily}" font-size="20" fill="${htmlEscape(themeTop)}">⌖</text><text x="${centerX}" y="${centerY + 8}" text-anchor="middle" font-family="${fontFamily}" font-size="17" font-weight="600" fill="#43586b">${htmlEscape(emptyTitle)}</text><text x="${centerX}" y="${centerY + 34}" text-anchor="middle" font-family="${fontFamily}" font-size="12" fill="#687786">${htmlEscape(emptyDescription)}</text>`;
  }
  const height = Math.ceil(contentTop + contentHeight + 20 + 2);
  const dateText = formatTitleDate();
  const dateFontSize = 12;
  const dateWidth = measureText(dateText, { ...defaultTextStyle, bold: true }, dateFontSize);
  const headerTitle = truncateText(
    settings.Pages.Basic.windowTitle,
    Math.max(40, width - 13 - 12 - dateWidth - 14),
    titleStyle,
    17,
  );
  const themeTop = htmlEscape(settings.Pages.Basic.themeTop);
  const themeBottom = htmlEscape(settings.Pages.Basic.themeBottom);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${themeBottom}"/><rect width="${width}" height="42" fill="${themeTop}"/><text x="13" y="27" font-family="${fontFamily}" font-size="17" font-weight="700" fill="#ffffff">${htmlEscape(headerTitle)}</text><text x="${width - 13}" y="26" text-anchor="end" font-family="${fontFamily}" font-size="${dateFontSize}" font-weight="600" fill="#ffffff" fill-opacity="0.86">${htmlEscape(dateText)}</text>${gridMarkup}<path d="M0.5 42V${height - 0.5}H${width - 0.5}V42" fill="none" stroke="#d4e0ea"/></svg>`;
}
