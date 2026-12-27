import { render, setMacLanguages } from "../helpers/test-utils";
import { TrashList } from "@/components/notes/trash-list";

type TrashedNote = { id: string; title: string; trashedAt: Date };
let mockNotes: TrashedNote[] = [];
jest.mock("@/hooks/use-trashed-notes", () => ({
  useTrashedNotes: () => ({ notes: mockNotes, loading: false }),
}));
jest.mock("@/db", () => ({ database: { get: jest.fn(), write: jest.fn() } }));

describe("TrashList", () => {
  beforeEach(() => {
    mockNotes = [{ id: "n1", title: "Untitled", trashedAt: new Date(2026, 10, 3, 12) }];
  });

  it("shows when a note was deleted, and what can be done with it", () => {
    const { getByText } = render(<TrashList />);
    expect(getByText("Untitled")).toBeTruthy();
    expect(getByText(`Deleted ${mockNotes[0].trashedAt.toLocaleDateString()}`)).toBeTruthy();
    expect(getByText("Restore")).toBeTruthy();
    expect(getByText("Delete")).toBeTruthy();
  });

  it("is in Polish on a Polish Mac", () => {
    setMacLanguages("pl-PL");
    const { getByText } = render(<TrashList />);
    expect(getByText("Kosz")).toBeTruthy();
    expect(getByText("Bez tytułu")).toBeTruthy();
    expect(getByText("W koszu od 3.11.2026")).toBeTruthy();
    expect(getByText("Przywróć")).toBeTruthy();
    expect(getByText("Usuń trwale")).toBeTruthy();
  });

  it("says so when the trash is empty", () => {
    mockNotes = [];
    setMacLanguages("pl-PL");
    expect(render(<TrashList />).getByText("Kosz jest pusty")).toBeTruthy();
  });
});
