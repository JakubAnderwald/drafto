import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { SupportEn } from "@/app/support/support-en";
import { PolicyEn } from "@/app/privacy/policy-en";

describe("Support page", () => {
  it("describes the in-app deletion flow before the email fallback", () => {
    render(<SupportEn />);

    const heading = screen.getByRole("heading", { level: 3, name: "How do I delete my account?" });
    // The answer is every sibling after the question, up to the next question (if any).
    const answer: string[] = [];
    let el = heading.nextElementSibling;
    while (el && el.tagName !== "H3") {
      answer.push(el.textContent ?? "");
      el = el.nextElementSibling;
    }
    const text = answer.join(" ");

    expect(text).toMatch(/Web:.*Settings.*Delete account/);
    expect(text).toMatch(/iPhone, iPad and Android:.*Settings.*Delete account/);
    expect(text).toMatch(/Mac:.*⋯.*sidebar.*choose Delete account\./);
    expect(text.indexOf("Delete account")).toBeLessThan(text.indexOf("support@drafto.eu"));
    expect(text).toMatch(/within 30 days/);
  });

  it("links to the account deletion page from the answer and the footer", () => {
    render(<SupportEn />);

    expect(screen.getByRole("link", { name: "how to delete your account" })).toHaveAttribute(
      "href",
      "/account/delete",
    );
    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByRole("link", { name: "Delete your account" })).toHaveAttribute(
      "href",
      "/account/delete",
    );
    expect(within(footer).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/privacy",
    );
  });

  it("puts the contact block above the common questions", () => {
    render(<SupportEn />);

    const contact = screen.getByRole("heading", { level: 2, name: "Contact us" });
    const questions = screen.getByRole("heading", { level: 2, name: "Common questions" });
    expect(
      contact.compareDocumentPosition(questions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const block = contact.parentElement as HTMLElement;
    expect(within(block).getByRole("link", { name: "support@drafto.eu" })).toHaveAttribute(
      "href",
      "mailto:support@drafto.eu",
    );
    expect(block).toHaveTextContent(/An AI assistant helps us sort and answer support email/);
    expect(within(block).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute(
      "href",
      "/privacy",
    );
  });

  it("only points to the support@drafto.eu mailbox", () => {
    render(<SupportEn />);

    const mailtos = screen
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"))
      .filter((href) => href?.startsWith("mailto:"));
    expect(mailtos.length).toBeGreaterThan(0);
    expect(new Set(mailtos)).toEqual(new Set(["mailto:support@drafto.eu"]));
    expect(document.body.innerHTML).not.toContain("privacy@drafto.eu");
  });
});

/** Text of an h2 section: every sibling after the heading, up to the next h2. */
function sectionText(name: RegExp): string {
  const heading = screen.getByRole("heading", { level: 2, name });
  const parts: string[] = [];
  let el = heading.nextElementSibling;
  while (el && el.tagName !== "H2") {
    parts.push(el.textContent ?? "");
    el = el.nextElementSibling;
  }
  return parts.join(" ");
}

const rowFor = (service: string) =>
  screen.getByRole("cell", { name: service }).closest("tr") as HTMLElement;

describe("Privacy policy page", () => {
  it("shows the updated date and keeps the effective date", () => {
    render(<PolicyEn />);

    expect(screen.getByText(/Effective date: March 8, 2026/)).toHaveTextContent(
      "Last updated: December 23, 2026",
    );
  });

  it("says the apps keep attachments on the device for offline use, and erase them on sign-out", () => {
    render(<PolicyEn />);

    const offline = screen.getByRole("heading", { name: "Offline data" }).parentElement
      ?.textContent;
    expect(offline).toMatch(/keep a copy\s+of your image attachments on the device/);
    expect(offline).toMatch(/stays on the device after it uploads/);
    expect(offline).toMatch(/Other files you attach stay on the device only until\s+they upload/);
    expect(offline).toMatch(/300\u00a0MB on iPhone, iPad\s+and Android, 1\u00a0GB on macOS/);
    expect(offline).toMatch(
      /Once you\s+delete a note permanently in that app, the copies of its images are removed the next\s+time the app starts and syncs/,
    );
    // The apps don't pull permanent deletions made elsewhere, so the policy
    // mustn't promise those images go at the next sync.
    expect(offline).not.toMatch(/on that device or another/);
    expect(offline).toMatch(
      /A note deleted\s+permanently anywhere else \(on the web, in another app, or by the 30-day trash cleanup\)\s+is not removed from the app, so the copies of its images stay too/,
    );
    expect(offline).toMatch(/Images in\s+notes in the trash are kept/);
    expect(offline).toMatch(/The local copy, attachments included, is erased when you sign out/);
    // The image copies are a re-downloadable cache, left out of device backups (ADR-0107).
    expect(offline).toMatch(/These copies are left out of your\s+device.s backups/);
    expect(offline).toMatch(/Android device backups and Time Machine on macOS/);
    // On iOS the flag can fail without blocking the write, so the policy
    // mustn't promise the copies always stay out of iCloud.
    expect(offline).toMatch(
      /On iPhone and\s+iPad, the app marks them to be left out of iCloud backups/,
    );
    expect(offline).toMatch(/the copies can be included in an\s+iCloud backup/);
    expect(offline).not.toMatch(/iCloud backups on iPhone and iPad/);
  });

  it("identifies the data controller and a contact address", () => {
    render(<PolicyEn />);

    const controller = sectionText(/Who Is Responsible for Your Data/);
    expect(controller).toMatch(/Jakub Anderwald/);
    expect(controller).toMatch(/Warsaw, Poland/);
    expect(controller).toMatch(/support@drafto\.eu/);
  });

  it("describes Google and Apple sign-in and the review and suspension of accounts", () => {
    render(<PolicyEn />);

    const collected = sectionText(/Data We Collect/);
    expect(collected).toMatch(/Sign in with Google or Apple: no password is created/);
    expect(collected).toMatch(/Google shares your email address and basic profile/);
    expect(collected).toMatch(/Apple shares your email address, which can be a private relay/);
    expect(collected).toMatch(/Anyone can create a Drafto account, and it is active as soon as/);
    expect(collected).toMatch(/We may suspend an account that is used for spam or abuse/);
    expect(collected).not.toMatch(/invite-only/);
    expect(collected).toMatch(/earlier versions of its content for up to 30 days/);
    expect(collected).toMatch(/take more space than your note content quota/);
    expect(collected).toMatch(/note content quota \(25 MB by default\)/);
  });

  it("discloses Session Replay, says PostHog is not enabled, and keeps the native-apps sentence", () => {
    render(<PolicyEn />);

    expect(screen.getByText(/Sentry Session Replay/)).toHaveTextContent(
      /about 10% of web sessions and every session in which an error occurs/,
    );
    expect(screen.getByText(/All text and form inputs are masked/)).toBeInTheDocument();
    expect(screen.getByText(/includes PostHog/)).toHaveTextContent(
      /not enabled: no PostHog key is configured, so nothing is sent to PostHog/,
    );
    // Usage days are first-party analytics (#821), so "not enabled" names PostHog only.
    expect(screen.getByRole("heading", { name: "PostHog (not enabled)" })).toBeInTheDocument();
    expect(screen.getByText(/includes PostHog/)).toHaveTextContent(
      /before we turn on PostHog or any other third-party analytics/,
    );
    expect(screen.queryByRole("heading", { name: /^Analytics/ })).not.toBeInTheDocument();
    const nativeApps = screen.getByText(
      /The iOS, Android and macOS apps contain no analytics or crash-reporting SDK/,
    );
    // The apps now send usage days (#821), so the old "no usage analytics" claim must stay gone.
    expect(nativeApps).toHaveTextContent(/no usage data other than your usage days/);
    expect(nativeApps).not.toHaveTextContent(/no usage analytics/);
    // Nothing is collected anonymously: usage days are tied to the account.
    expect(document.body.textContent).not.toMatch(/anonymous/i);
  });

  it("explains usage days: what is recorded, on which apps, why, and for how long", () => {
    render(<PolicyEn />);

    const heading = screen.getByRole("heading", { level: 4, name: "Days you use Drafto" });
    // The part is every sibling after its heading, up to the next h3 or h4.
    const parts: string[] = [];
    let el = heading.nextElementSibling;
    while (el && el.tagName !== "H3" && el.tagName !== "H4") {
      parts.push(el.textContent ?? "");
      el = el.nextElementSibling;
    }
    const usage = parts.join(" ");

    expect(heading.previousElementSibling).toHaveTextContent("Device and usage data");
    // One row per day and client tag: web, mobile-ios, mobile-android, desktop-macos, web-mcp.
    expect(usage).toMatch(
      /which days you use it, and on which kind of app: the web app, iOS, Android, macOS, or an AI assistant/,
    );
    expect(usage).toMatch(/so days spent offline count too/);
    // Only a `tools/call` records an MCP day, never the handshake or `tools/list`.
    expect(usage).toMatch(/recorded when it uses Drafto with your API key/);
    expect(usage).toMatch(/Merely connecting to Drafto doesn.t count/);
    // content_changes is a nightly count from note_content_history and new notes.
    expect(usage).toMatch(/Each night we add a count/);
    expect(usage).toMatch(/we never record which notes you open or anything you write/);
    expect(usage).toMatch(/only to understand overall usage/);
    expect(usage).toMatch(/stored in our database at Supabase, kept for 13 months/);
    expect(usage).toMatch(/deleted with your account/);
  });

  it("describes the saved email language and the language cookie", () => {
    render(<PolicyEn />);

    const collected = sectionText(/Data We Collect/);
    expect(collected).toMatch(/the language \(English or Polish\) to write our emails to you in/);
    // `LANGUAGE_COOKIE_MAX_AGE_SECONDS` in src/lib/i18n/config.ts is one year.
    expect(collected).toMatch(
      /only to keep you signed in and, if you choose a language, to remember that choice for a year/,
    );
  });

  it("names the stored day markers and queue for usage days", () => {
    render(<PolicyEn />);

    const collected = sectionText(/Data We Collect/);
    // Web: sessionStorage "drafto:activity-day:<userId>" holds "<day>".
    expect(collected).toMatch(
      /the web app keeps a day marker \(your account ID and today's date\) so it records each usage day only once per browser session/,
    );
    // Native: the "drafto_activity_days" queue in the WatermelonDB (SQLite) local storage.
    expect(collected).toMatch(/holds up to 30 usage days that have not been sent yet/);
    expect(sectionText(/API Keys and MCP/)).toMatch(
      /Each day an assistant uses one of your keys is recorded as one of your usage days/,
    );
    expect(sectionText(/Data Storage and Security/)).toMatch(
      /note history and usage days are stored by Supabase in the EU/,
    );
    expect(rowFor("Supabase")).toHaveTextContent("usage days");
  });

  it("names every way device data reaches a third party, not just the SDKs", () => {
    render(<PolicyEn />);

    const collected = sectionText(/Data We Collect/);
    // 100% performance tracing records request URLs: search terms and signed attachment links.
    expect(collected).toMatch(/can include what you type into search, and the file names/);
    // NetInfo's default reachability check on iOS and macOS.
    expect(collected).toMatch(/the iOS and macOS apps send a small request to a Google server/);
    expect(collected).toMatch(/Supabase, which runs our database.*including your IP address/);
    expect(rowFor("Google")).toHaveTextContent("internet connection check in the iOS and macOS");
  });

  it("gives a legal basis for each purpose", () => {
    render(<PolicyEn />);

    const purposes = sectionText(/How We Use Your Data/);
    expect(purposes).toMatch(
      /Provide the Service:.*performance of our contract.*Art\. 6\(1\)\(b\)/,
    );
    expect(purposes).toMatch(/Fix issues and keep the Service secure:.*legitimate interest/);
    expect(purposes).toMatch(/Provide support:.*legitimate interest/);
    expect(purposes).toMatch(
      /Understand overall usage:.*from usage days.*legitimate interest.*Art\. 6\(1\)\(f\)/,
    );
    expect(purposes).toMatch(/not.*use your note content for advertising, training AI models/);
  });

  it("lists the processors with what each receives", () => {
    render(<PolicyEn />);

    expect(rowFor("Supabase")).toHaveTextContent("EU, Ireland");
    expect(rowFor("Sentry")).toHaveTextContent("web app and drafto.eu servers only");
    expect(rowFor("Sentry")).toHaveTextContent("Session Replay");
    expect(rowFor("Resend")).toHaveTextContent("password reset");
    expect(rowFor("Zoho Mail")).toHaveTextContent("EU data centre");
    expect(rowFor("Anthropic")).toHaveTextContent("support email");
    expect(rowFor("GitHub")).toHaveTextContent(
      "your email address (not shown on the issue page, but readable through GitHub's API)",
    );
    expect(screen.queryByRole("cell", { name: /Expo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("cell", { name: "PostHog" })).not.toBeInTheDocument();
  });

  it("says plainly how support email is handled by AI and published to GitHub", () => {
    render(<PolicyEn />);

    const sharing = sectionText(/Data Sharing/);
    expect(sharing).toMatch(/AI assistant \(Claude, made by Anthropic\) reads each support email/);
    expect(sharing).toMatch(/answers many questions automatically/);
    expect(sharing).toMatch(/privacy rights are always handled by a person/);
    expect(sharing).toMatch(/public GitHub repository/);
    expect(sharing).toMatch(/The issue usually quotes your message/);
    expect(sharing).toMatch(/Any attachments you sent.*are uploaded to the same public repository/);
    expect(sharing).toMatch(/anyone can read it through GitHub's API/);
  });

  it("explains API keys and MCP access", () => {
    render(<PolicyEn />);

    const mcp = sectionText(/API Keys and MCP/);
    expect(mcp).toMatch(/This only happens at your direction/);
    expect(mcp).toMatch(/read and write access to all of your notebooks and notes/);
    expect(mcp).toMatch(/Revoking a key in Settings stops it working immediately/);
  });

  it("covers international transfers and the actual storage region", () => {
    render(<PolicyEn />);

    const transfers = sectionText(/International Transfers/);
    for (const provider of ["Vercel", "Sentry", "Resend", "Anthropic", "GitHub"]) {
      expect(transfers).toContain(provider);
    }
    expect(transfers).toMatch(/Data Privacy Framework/);
    expect(transfers).toMatch(/Standard Contractual Clauses/);

    const storage = sectionText(/Data Storage and Security/);
    expect(storage).toMatch(/West EU, Ireland/);
    expect(storage).toMatch(/iOS Keychain/);
    expect(storage).toMatch(/macOS app keeps it in app-sandboxed local storage \(AsyncStorage\)/);
    expect(storage).toMatch(/not in the macOS Keychain/);
    expect(storage).not.toMatch(/EU\/US/);
    expect(storage).not.toMatch(/backups/);
  });

  it("states the rights accurately, including the export format and how to correct data", () => {
    render(<PolicyEn />);

    const rights = sectionText(/Your Rights/);
    expect(rights).toMatch(/Evernote \(\.enex\) format from the web app/);
    expect(rights).toMatch(/contact support@drafto\.eu to change your email address/);
    expect(rights).not.toMatch(/through account settings/);
    expect(rights).toMatch(/object to processing based on our legitimate interests/);
    // Deletion keeps the data listed under "Data held outside your account".
    expect(rights).toMatch(/Delete your account and the data stored in it/);
    expect(rights).toMatch(/Some data held outside your account is kept/);
    expect(rights).not.toMatch(/all associated data/);
  });

  it("describes trash purging and note history retention", () => {
    render(<PolicyEn />);

    const retention = sectionText(/Data Retention/);
    expect(retention).toMatch(/permanently deleted from our servers automatically 30 days later/);
    expect(retention).toMatch(/delete them yourself at any time from the Trash/);
    expect(retention).toMatch(
      /Earlier versions of a note's content are deleted automatically after 30 days/,
    );
    // Mobile and desktop sync never apply server-side deletions (desktop's detection is inert),
    // so the local copy outlives the server one.
    expect(retention).toMatch(
      /In the iPhone, iPad, Android and macOS apps, a note already synced to the device is\s+not removed/,
    );
    expect(retention).toMatch(/GitHub issues filed from your support emails/);
    expect(retention).toMatch(/notification emails our administrator received/);
    // Only the run logs are pruned (support-agent.sh); the per-issue routing
    // record in logs/support-state.json is kept until removed on request.
    expect(retention).toMatch(/Our support system deletes its run logs after 30 days\. It keeps/);
    expect(retention).toMatch(/subject line and Zoho message reference/);
    expect(retention).toMatch(/until you ask us to remove them/);
    // rollup_usage_daily deletes usage_daily rows older than 13 months.
    expect(retention).toMatch(/Usage days are kept for 13 months, then deleted automatically/);
  });

  it("describes immediate in-app deletion and links to the deletion page", () => {
    render(<PolicyEn />);

    expect(screen.getByText(/Deletion is immediate/)).toBeInTheDocument();
    expect(
      screen.getByText(
        /When you delete your account in the app, we immediately delete your account, notebooks, notes, note history, attachments, API keys and usage days/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/by email, we process the request within 30 days/)).toBeInTheDocument();
    expect(
      screen.getByText(/we then ask Apple to end Drafto.s access to your Apple ID/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Ending that access is best effort: if you skip that step, or something goes wrong with it or with our request to Apple, your account is still deleted/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "how to remove Drafto from your Apple ID" }),
    ).toHaveAttribute("href", "/account/delete#sign-in-with-apple");
    expect(rowFor("Apple")).toHaveTextContent(
      /When you delete an Apple-linked account on the web, iOS, Android or macOS, we ask Apple to end Drafto.s access/,
    );
    expect(rowFor("Apple")).toHaveTextContent(
      /On the web, Apple.s sign-in script loads from Apple.s servers when you open the delete-account dialog, so Apple receives your IP address and browser details/,
    );
    expect(
      screen.getByText(
        /If you use Sign in with Apple and delete your account[\s\S]*Apple.s sign-in script loads from Apple.s servers\s+when you open the delete-account dialog/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "how to delete your account" })).toHaveAttribute(
      "href",
      "/account/delete",
    );

    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByRole("link", { name: "Delete your account" })).toHaveAttribute(
      "href",
      "/account/delete",
    );
    expect(within(footer).getByRole("link", { name: "Support" })).toHaveAttribute(
      "href",
      "/support",
    );
  });

  it("has a contents list that links to every numbered section", () => {
    render(<PolicyEn />);

    const contents = screen.getByRole("navigation", { name: "On this page" });
    const links = within(contents).getAllByRole("link");
    const sectionHeadings = screen
      .getAllByRole("heading", { level: 2 })
      .filter((heading) => heading.closest("section"));
    expect(links).toHaveLength(12);
    expect(sectionHeadings).toHaveLength(links.length);

    const targets = links.map((link) => (link.getAttribute("href") ?? "").replace(/^#/, ""));
    // Sections render in contents order, so heading N is the Nth section on the page.
    expect(sectionHeadings.map((heading) => heading.closest("section")?.id)).toEqual(targets);
    targets.forEach((id, index) => {
      const section = document.getElementById(id) as HTMLElement;
      expect(section.tagName).toBe("SECTION");
      expect(within(section).getByRole("heading", { level: 2 })).toHaveTextContent(
        `${index + 1}. ${links[index].textContent}`,
      );
    });
  });

  it("links its cross-references to the sections they name", () => {
    render(<PolicyEn />);

    expect(screen.getByRole("link", { name: "Section 2" })).toHaveAttribute(
      "href",
      "#data-we-collect",
    );
    expect(screen.getByRole("link", { name: "Section 4" })).toHaveAttribute(
      "href",
      "#data-sharing",
    );
    expect(screen.getByRole("link", { name: "Section 5" })).toHaveAttribute(
      "href",
      "#connected-ai-assistants",
    );
    const rightsLinks = screen.getAllByRole("link", { name: "Your Rights" });
    expect(rightsLinks.map((link) => link.getAttribute("href"))).toEqual([
      "#your-rights",
      "#your-rights",
    ]);
    const retentionLinks = screen.getAllByRole("link", { name: "Data Retention" });
    expect(retentionLinks.map((link) => link.getAttribute("href"))).toEqual([
      "#retention",
      "#retention",
    ]);
  });

  it("labels each sharing-table cell with its column for the stacked phone layout", () => {
    render(<PolicyEn />);

    const table = screen.getByRole("table");
    const columns = within(table)
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    expect(columns).toEqual(["Service", "Purpose", "Data shared"]);
    for (const row of within(table).getAllByRole("row").slice(1)) {
      expect(
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.dataset.label),
      ).toEqual(columns);
    }
  });

  it("uses support@drafto.eu as the contact address", () => {
    render(<PolicyEn />);

    const links = screen.getAllByRole("link", { name: "support@drafto.eu" });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toHaveAttribute("href", "mailto:support@drafto.eu");
    }
    expect(document.body.innerHTML).not.toContain("privacy@drafto.eu");
  });
});
