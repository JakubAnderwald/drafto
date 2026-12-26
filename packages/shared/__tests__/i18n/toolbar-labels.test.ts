import { describe, expect, it } from "vitest";

import { englishNativeTranslator, nativeTranslator } from "../../src/i18n/native";
import { toolbarLabel, translateToolbarItems } from "../../src/i18n/toolbar-labels";

const polish = nativeTranslator("pl");

describe("toolbar labels", () => {
  it("translates TenTap's labels and leaves an unknown one as it is", () => {
    expect(toolbarLabel("Bold", polish)).toBe("Pogrubienie");
    expect(toolbarLabel("Heading 3", polish)).toBe("Nagłówek 3");
    expect(toolbarLabel("Something new", polish)).toBe("Something new");
  });

  it("keeps everything else on the items, and the items themselves in English", () => {
    const items = [{ label: "Undo", id: 1 }, { id: 2 }];
    expect(translateToolbarItems(items, polish)).toEqual([{ label: "Cofnij", id: 1 }, { id: 2 }]);
    expect(translateToolbarItems(items, englishNativeTranslator)).toBe(items);
  });
});
