import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MessageMarkdown from "./MessageMarkdown";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MessageMarkdown", () => {
  it("renders all heading levels and inline emphasis without changing the wrapper contract", () => {
    const text = "# First\n\n## Second\n\n### Third\n\n#### Fourth\n\n##### Fifth\n\n###### Sixth\n\n**Bold** and *italic* and ~~removed~~ and `inline code`.";
    const { container } = render(<MessageMarkdown text={text} className="preview" />);
    expect(container.firstElementChild?.className).toBe("message-markdown preview");
    for (let level = 1; level <= 6; level++) expect(screen.getByRole("heading", { level })).toBeTruthy();
    expect(container.querySelector("strong")?.textContent).toBe("Bold");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("del")?.textContent).toBe("removed");
    expect(container.querySelector("code")?.textContent).toBe("inline code");
    expect(container.querySelector("p h1, p div, p pre")).toBeNull();
  });

  it("preserves plain chat text, spaces, blank lines and trailing newlines", () => {
    const text = "  Привет,  команда!\nВторая строка\n\n\nЕщё абзац\n";
    const { container } = render(<MessageMarkdown text={text} />);
    const paragraph = container.querySelector(".message-markdown-plain");
    expect(paragraph?.textContent).toBe(text);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelector("pre, h1, a, br")).toBeNull();
  });

  it("renders an empty message without adding placeholder content", () => {
    const { container } = render(<MessageMarkdown text="" />);
    expect(container.firstElementChild?.childNodes).toHaveLength(0);
  });

  it("keeps escaped Markdown literal while rendering real Markdown", () => {
    const { container } = render(<MessageMarkdown text={"\\*literal\\* and **bold**"} />);
    expect(container.querySelector("p")?.textContent).toBe("*literal* and bold");
    expect(container.querySelector("em")).toBeNull();
  });

  it("supports soft, hard and CRLF linebreaks without adding breaks to inline code", () => {
    const { container } = render(<MessageMarkdown text={"**first\nsecond**\nthird  \nfourth\\\nfifth\r\nsixth `one\ntwo`"} />);
    expect(container.querySelectorAll("br")).toHaveLength(5);
    expect(container.querySelector("strong br")).not.toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("one two");
    expect(container.querySelector("code br")).toBeNull();
  });

  it("supports nested lists, multiline emphasis and quotes containing lists", () => {
    const { container } = render(<MessageMarkdown text={"> **Quote\n> continued**\n>\n> - Parent\n>   continuation\n>   1. Child *italic*\n>      - Deep ~~removed~~\n\n4. Outside\n5. Next"} />);
    expect(container.querySelector("blockquote strong br")).not.toBeNull();
    expect(container.querySelector("blockquote > ul > li > ol")).not.toBeNull();
    expect(container.querySelector("blockquote ul ol ul del")?.textContent).toBe("removed");
    expect(container.querySelector("blockquote > ul > li > br")).not.toBeNull();
    expect(container.querySelector(".message-markdown > ol")?.getAttribute("start")).toBe("4");
    expect(container.querySelector("blockquote em")?.textContent).toBe("italic");
  });

  it("preserves fenced code whitespace and does not parse code as Markdown or HTML", () => {
    const code = "  const text = '<img src=\"https://example.com/x\">';\n\t**literal**\n\n  last  \n";
    const { container } = render(<MessageMarkdown text={"```ts\n" + code + "```"} />);
    expect(container.querySelector("pre code")?.textContent).toBe(code);
    expect(container.querySelector("code")?.className).toBe("language-ts");
    expect(container.querySelector("pre")?.tabIndex).toBe(0);
    expect(container.querySelector("pre br, pre strong, img, textarea, [contenteditable]")).toBeNull();
  });

  it("renders GFM tables with inline formatting, alignment and a keyboard-focusable scroll region", () => {
    const { container } = render(<MessageMarkdown text={"| Name | Value |\n| :--- | ---: |\n| **Item** | `42` |\n| *Other* | ~~old~~ |"} />);
    const region = screen.getByRole("region", { name: "Таблица" });
    expect(region.tabIndex).toBe(0);
    expect(within(region).getByRole("table")).toBeTruthy();
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(screen.getAllByRole("cell")).toHaveLength(4);
    expect(container.querySelector("td strong")?.textContent).toBe("Item");
    expect(container.querySelector("td code")?.textContent).toBe("42");
    expect((screen.getAllByRole("columnheader")[1] as HTMLElement).style.textAlign).toBe("right");
  });

  it("opens only approved link protocols in isolated new tabs, including GFM autolinks and references", () => {
    render(<MessageMarkdown text={"[Secure](https://example.com/docs?q=1&x=2) [HTTP](http://example.com) [Mail](mailto:help@example.com)\n\nhttps://example.com/auto\n\n[Reference][doc]\n\n[doc]: HTTPS://example.com/reference"} />);
    const links = screen.getAllByRole("link");
    expect(links.map(link => link.getAttribute("href"))).toEqual([
      "https://example.com/docs?q=1&x=2", "http://example.com", "mailto:help@example.com",
      "https://example.com/auto", "HTTPS://example.com/reference",
    ]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });

  it.each([
    "javascript:alert%281%29",
    "JaVaScRiPt:alert%281%29",
    "javascript&#58;alert%281%29",
    "&#106;avascript:alert%281%29",
    "java&#x73;cript:alert%281%29",
    "java&#x09;script:alert%281%29",
    "java&#x0a;script:alert%281%29",
    "javascript%3Aalert%281%29",
    "%6A%61vascript%3Aalert%281%29",
    "%256Aavascript%253Aalert%281%29",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox%281%29",
    "file:///etc/passwd",
    "blob:https://example.com/id",
    "ftp://example.com/file",
    "//example.com/path",
    "/relative/path",
    "#fragment",
  ])("removes unsafe or unapproved link destination %s", url => {
    const { container } = render(<MessageMarkdown text={`[blocked](${url})\n\n[reference][bad]\n\n[bad]: ${url}`} />);
    expect(container.querySelector("a, [href]")).toBeNull();
    expect(container.textContent).toContain("blocked");
    expect(container.textContent).toContain("reference");
  });

  it("escapes raw HTML instead of creating active elements or event handlers", () => {
    const html = '<script>alert(1)</script>\n<iframe src="https://example.com"></iframe>\n<img src="https://example.com/x" onerror="alert(1)">\n<svg onload="alert(1)"></svg>\n<a href="javascript:alert(1)">raw link</a>';
    const { container } = render(<MessageMarkdown text={html} />);
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.textContent).toContain('onerror="alert(1)"');
    expect(container.querySelector("script, iframe, img, svg, a, [onerror], [onload]")).toBeNull();
  });

  it("shows image alt text without image elements or network requests, even inside links", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { container } = render(<MessageMarkdown text={"![Remote image](https://example.com/tracker.png)\n\n![Unsafe image](data:image/svg+xml;base64,PHN2Zz4=)\n\n![Local image](/attachments/id/file)\n\n![Reference image][image]\n\n[![Linked image](https://example.com/image.png)](https://example.com/page)\n\n![](https://example.com/empty.png)\n\n[image]: https://example.com/reference.png"} />);
    for (const alt of ["Remote image", "Unsafe image", "Local image", "Reference image", "Linked image", "Изображение"]) {
      expect(screen.getByText(alt)).toBeTruthy();
    }
    expect(container.querySelector("img, video, source, [src], [srcset]")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.com/page");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("renders task states as disabled read-only checkboxes, including nested tasks", () => {
    const text = "- [x] Done\n- [ ] Pending\n  - [x] Nested **done**";
    const { container, rerender } = render(<MessageMarkdown text={text} />);
    const tasks = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(tasks.map(task => task.checked)).toEqual([true, false, true]);
    for (const task of tasks) {
      const checked = task.checked;
      expect(task.disabled).toBe(true);
      expect(task.readOnly).toBe(true);
      task.click();
      expect(task.checked).toBe(checked);
    }
    expect(container.querySelector("li li strong")?.textContent).toBe("done");
    expect(container.querySelector("textarea, [contenteditable], button")).toBeNull();
    rerender(<MessageMarkdown text="- [ ] Changed" />);
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  });
});
