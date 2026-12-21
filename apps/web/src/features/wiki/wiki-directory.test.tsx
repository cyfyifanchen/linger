import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setLanguage } from "@/i18n/language";
import { LibraryLayout } from "@/features/library/library-layout";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  loggedInWikiRuntime,
  serveWikiDocuments,
  wikiDocument,
} from "./wiki.test-support";
import { WikiCollectionPage } from "./wiki-collection-page";
import { WikiGraphPage } from "@/features/memory/wiki-graph-page";
import { filterWikiGraph, wikiPageKey } from "./wiki-display-state";
import type { WikiGraphData } from "@/features/memory/wiki-graph-model";
import type { TeamHubPersonalProfileDocument } from "@/features/teamhub/teamhub-types";

// Exercise Profile navigation and content with the real renderer, independently
// of the test server's first transform of the lazy Profile module.
beforeAll(async () => {
  await import("./wiki-profile-page");
});

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});
const graph: WikiGraphData = {
  types: ["Project"],
  nodes: ["projects/alpha", "projects/beta"].map((id) => ({
    id,
    title: id,
    category: "Project",
    description: "",
    tags: [],
    body: "",
    size: 1,
    links: ["projects/alpha"],
    backlinks: ["projects/beta"],
  })),
  edges: [{ source: "projects/alpha", target: "projects/beta" }],
};
const emptyModule = { overview: "", points: [] };
function profileDocument(
  overrides: Partial<TeamHubPersonalProfileDocument> = {},
): TeamHubPersonalProfileDocument {
  return {
    name: "Jenny Bin",
    background: {
      overview: "Existing personal profile",
      points: [],
      timeline: [],
    },
    communication_style: emptyModule,
    working_style: emptyModule,
    preferences: emptyModule,
    writing_style: emptyModule,
    ...overrides,
  };
}
const moduleHeadings = [
  "Background",
  "Communication style",
  "Working style",
  "Preferences",
  "Writing style",
];
async function setup(
  initial = "/t/tenant-northstar/library/wiki",
  profile = profileDocument(),
  pageKeys: Record<string, string> = {},
  profileResponse?: object,
) {
  const runtime = await loggedInWikiRuntime();
  const pages = ["alpha", "beta"].map((id) => {
    const page = wikiDocument(id, id, "wiki_page");
    page.from[0]!.page_key = pageKeys[id] ?? `projects/${id}.md`;
    return page;
  });
  serveWikiDocuments(runtime).mockResolvedValue({
    items: pages,
    page: { has_more: false },
  });
  runtime.server.on(
    "GET",
    "/v0/documents/{documentId}",
    ({ params }) => pages.find((page) => page.id === params.documentId)!,
  );
  vi.spyOn(runtime.client, "getPersonalProfile").mockResolvedValue(
    (profileResponse ?? { current: { profile } }) as Awaited<
      ReturnType<typeof runtime.client.getPersonalProfile>
    >,
  );
  vi.spyOn(
    runtime.client,
    "getPersonalKnowledgeGraphVisualization",
  ).mockResolvedValue(`const graph=${JSON.stringify(graph)};\n`);
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          {
            path: "/t/:tenantId/library/wiki/:collection?",
            element: <WikiCollectionPage />,
          },
          {
            path: "/t/:tenantId/library/wiki/graph",
            element: <WikiGraphPage />,
          },
          {
            path: "/t/:tenantId/documents/:documentId",
            element: <h1>Document</h1>,
          },
        ],
      },
    ],
    { initialEntries: [initial] },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, router, runtime, queryClient, pages };
}
describe("Wiki directory", () => {
  it("opens Wiki on the Profile tab and switches to the Wiki tab", async () => {
    await setup();
    expect(
      screen.queryByRole("navigation", { name: "Wiki directory" }),
    ).toBeNull();
    expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("button", { name: /Upload/ })).toBeNull();
    expect(
      await screen.findByRole("article", { name: "Profile content" }),
    ).toHaveTextContent("Existing personal profile");
    const details = screen.getByRole("complementary", {
      name: "Profile details",
    });
    // The page title is Wiki; the name appears once, in the details card.
    const name = within(details).getByRole("heading", { level: 2 }).textContent;
    expect(screen.getAllByRole("heading", { name })).toHaveLength(1);
    expect(
      screen.getByRole("heading", { name: "Wiki", level: 1 }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Change cover" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    const content = screen.getByRole("article", { name: "Profile content" });
    expect(content).toHaveAttribute("data-editable", "false");
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Background"]);
    expect(
      screen.getByRole("complementary", { name: "Profile details" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Wiki" }));
    expect(screen.getByRole("tab", { name: "Wiki" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.queryByRole("article", { name: "Profile content" }),
    ).toBeNull();
  });
  it("shows the account name once, in the details card, not in the Profile body", async () => {
    await setup("/t/tenant-northstar/library/wiki/profile");
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    expect(screen.getAllByRole("heading", { name: "Jenny Bin" })).toHaveLength(
      1,
    );
    expect(
      within(content).queryByRole("heading", { name: "Jenny Bin" }),
    ).toBeNull();
    expect(content).toHaveTextContent("Existing personal profile");
  });
  it("renders non-empty modules from their fields and hides empty modules", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Runs research at Northstar.",
          points: [
            { title: "Current work", text: "Owns the roadmap.", items: [] },
          ],
          timeline: [],
        },
        communication_style: {
          overview: "# Not a heading *or emphasis*",
          points: [
            {
              title: "Meetings",
              text: "",
              items: ["Sends agendas first", "Writes follow-ups"],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Background" });
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => [heading.tagName, heading.textContent]),
    ).toEqual([
      ["H2", "Background"],
      ["H2", "Communication style"],
    ]);
    const bullets = [
      ...content.querySelectorAll('[data-content-type="bulletListItem"]'),
    ].map((bullet) => bullet.textContent);
    expect(bullets).toEqual(
      expect.arrayContaining([
        "Current work: Owns the roadmap.",
        "Sends agendas first",
        "Writes follow-ups",
      ]),
    );
    expect(content).toHaveTextContent("# Not a heading *or emphasis*");
    expect(content).toHaveTextContent("Runs research at Northstar.");
  });
  it("renders all five module headings in order when populated", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        communication_style: { overview: "Direct and clear.", points: [] },
        working_style: { overview: "Iterative and pragmatic.", points: [] },
        preferences: { overview: "Prefers concise summaries.", points: [] },
        writing_style: { overview: "Short structured sentences.", points: [] },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Writing style" });
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => [heading.tagName, heading.textContent]),
    ).toEqual(moduleHeadings.map((heading) => ["H2", heading]));
  });
  it("renders the Background overview, then its timeline newest first", async () => {
    const place = "\u676d\u5dde";
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              period: "2019.06–2020.01",
              organization: "Example Lab",
              place: "",
              role: "",
              description: "Built screening models.",
              details: [],
            },
            {
              period: "2026.02–Present",
              organization: "Example Co",
              place,
              role: "Product Manager",
              description: "Leads the voice product.",
              details: [
                "Owns the voice assistant launch.",
                "Works with the agent team.",
              ],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Background" });
    const timeline = within(content).getByRole("list", { name: "Timeline" });
    const entries = [
      ...timeline.querySelectorAll(".wiki-profile-timeline-entry"),
    ].map((entry) => entry.textContent);
    expect(entries).toEqual([
      `2026.02–PresentExample Co · ${place}Product Manager`,
      "2019.06–2020.01Example Lab",
    ]);
    expect(within(content).queryByText("Leads the voice product.")).toBeNull();
    expect(
      within(content).queryByText("Owns the voice assistant launch."),
    ).toBeNull();
    const overview = within(content).getByText("Avery leads research.");
    expect(
      overview.compareDocumentPosition(timeline) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("strips upper-bound markers across standalone and ranged periods while sorting newest first", async () => {
    const entry = (period: string, organization: string) => ({
      period,
      organization,
      place: "",
      role: "",
      description: "",
      details: [],
    });
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview:
            "Avery leads research (\u22642020 internships, 2019\u2013\u22642023, SLA - <= 50ms, \u2264 3 bullets).",
          points: [],
          timeline: [
            entry("", "Blank Period Lab"),
            entry("Undated", "Undated Org"),
            entry("2020", "Example Co"),
            entry("\u22642020", "Example Lab"),
            entry("<=2020", "Second Lab"),
            entry("\u2013\u22642020", "Third Lab"),
            entry("2019\u2013\u22642024", "Research Org"),
            entry("\u20132024", "Recent Lab"),
            entry("2019\u2013Present", "Earlier Current"),
            entry("\u20132018", "Example University"),
            entry("2021\u2013Present", "Dated Current"),
            entry("Present", "Current Co"),
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const timeline = await within(content).findByRole("list", {
      name: "Timeline",
    });
    const entries = [
      ...timeline.querySelectorAll(".wiki-profile-timeline-entry"),
    ].map((item) => item.textContent);
    expect(entries).toEqual([
      "PresentCurrent Co",
      "2021\u2013PresentDated Current",
      "2019\u2013PresentEarlier Current",
      "\u20132024Recent Lab",
      "2019\u20132024Research Org",
      "2020Example Co",
      "\u20132020Example Lab",
      "\u20132020Second Lab",
      "\u20132020Third Lab",
      "\u20132018Example University",
      "Blank Period Lab",
      "UndatedUndated Org",
    ]);
    expect(content).toHaveTextContent(
      "Avery leads research (2020 internships, 2019\u20132023,",
    );
    expect(content).toHaveTextContent("\u2264 3 bullets).");
    expect(content.textContent).not.toMatch(
      /(?:[\u2264\u2266]|<=)\s*(?:19|20)\d{2}/,
    );

    try {
      await act(() => setLanguage("zh-CN"));
      const periods = [
        ...content.querySelectorAll(".wiki-profile-timeline-period"),
      ];
      expect(periods.slice(0, 4).map((item) => item.textContent)).toEqual([
        "\u81f3\u4eca",
        "2021\u2013\u81f3\u4eca",
        "2019\u2013\u81f3\u4eca",
        "\u20132024",
      ]);
    } finally {
      await act(() => setLanguage("en"));
    }
    expect(content).toHaveTextContent("2021\u2013Present");
  });
  it("collapses the date column when every timeline entry is undated", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              kind: "employment",
              period: "",
              organization: "Example Lab",
              place: "",
              role: "Intern",
              description: "",
              details: [],
            },
            {
              kind: "education",
              period: "",
              organization: "Example University",
              place: "",
              role: "BS",
              description: "",
              details: [],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const groups = content.querySelector(".wiki-profile-timeline-groups");
    expect(groups).toHaveClass("wiki-profile-timeline-groups-undated");
    expect(
      content.querySelectorAll(".wiki-profile-timeline-period"),
    ).toHaveLength(0);
    expect(content).toHaveTextContent("Example Lab");
    expect(content).toHaveTextContent("Example University");
  });
  it("separates Employment and Education sections newest first when entries carry kind", async () => {
    const entry = (
      kind: "employment" | "education",
      period: string,
      organization: string,
    ) => ({
      kind,
      period,
      organization,
      place: "",
      role: "",
      description: "",
      details: [],
    });
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            entry("education", "2011\u20132015", "Zhejiang University"),
            entry("employment", "2019\u2013\u22642024", "Research Org"),
            entry("employment", "Present", "Simplex AI"),
            entry("education", "2015\u20132019", "HKUST"),
            entry("employment", "\u20132024", "DeepSeek"),
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const employmentList = await within(content).findByRole("list", {
      name: "Employment",
    });
    const educationList = within(content).getByRole("list", {
      name: "Education",
    });
    expect(
      employmentList.compareDocumentPosition(educationList) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      [...employmentList.querySelectorAll(".wiki-profile-timeline-entry")].map(
        (item) => item.textContent,
      ),
    ).toEqual([
      "PresentSimplex AI",
      "\u20132024DeepSeek",
      "2019\u20132024Research Org",
    ]);
    expect(
      [...educationList.querySelectorAll(".wiki-profile-timeline-entry")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["2015\u20132019HKUST", "2011\u20132015Zhejiang University"]);
  });
  it("renders only the populated section when a typed timeline has only Employment", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              kind: "employment",
              period: "Present",
              organization: "Simplex AI",
              place: "",
              role: "Founder",
              description: "",
              details: [],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    expect(
      await within(content).findByRole("heading", { name: "Employment" }),
    ).toBeVisible();
    expect(
      within(content).queryByRole("heading", { name: "Education" }),
    ).toBeNull();
  });
  it("normalizes all upper-bound period variants for timeline display", async () => {
    const { formatTimelinePeriod, sanitizeProfileText } =
      await import("./wiki-profile-timeline");
    for (const [raw, cleaned] of [
      [
        "Held internships \u22642020 and worked 2019\u2013\u22642023 (SLA - <= 50ms).",
        "Held internships 2020 and worked 2019\u20132023 (SLA - <= 50ms).",
      ],
      [
        "Prefers replies in \u2264 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars).",
        "Prefers replies in \u2264 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars).",
      ],
    ] as const) {
      expect(sanitizeProfileText(raw)).toBe(cleaned);
    }
    for (const [stored, displayed] of [
      ["\u22642020", "\u20132020"],
      [" \u2264 2020 ", "\u20132020"],
      ["<=2020", "\u20132020"],
      ["\u22662020", "\u20132020"],
      ["\u2013\u22642020", "\u20132020"],
      ["-<= 2020", "\u20132020"],
      ["\u22642020.05", "\u20132020.05"],
      ["\u22642020-05", "\u20132020-05"],
      ["\u22642020-05-12", "\u20132020-05-12"],
      ["2019\u2013\u22642024", "2019\u20132024"],
      ["2019 - <= 2024", "2019\u20132024"],
      ["2019.06\u2013\u22642024.01", "2019.06\u20132024.01"],
      ["\u22642019\u20132024", "2019\u20132024"],
      ["\u22642019\u2013\u22642024", "2019\u20132024"],
      ["\u22642019-2024", "2019-2024"],
      ["\u22642019\u2013Present", "2019\u2013Present"],
      ["2018\u20132018", "2018"],
      ["2018-2018", "2018"],
      ["2018 - 2018", "2018"],
      ["2018\u2013\u22642018", "2018"],
      ["\u22642018\u20132018", "2018"],
      ["\u22642018\u2013\u22642018", "2018"],
      ["2019\u20132024", "2019\u20132024"],
      ["\u20132018", "\u20132018"],
      ["2020", "2020"],
      ["Present", "Present"],
    ] as const) {
      expect(formatTimelinePeriod(stored)).toBe(displayed);
    }
  });
  it("says the Profile is being written while an Agent builds it", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki",
      undefined,
      {},
      {
        building_since: "2026-11-07T08:00:00Z",
      },
    );
    expect(await screen.findByText("Getting to know you…")).toBeVisible();
    expect(screen.queryByText("Add source", { selector: "button" })).toBeNull();
  });
  it("keeps the current Profile under the update card", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki",
      undefined,
      {},
      {
        building_since: "2026-11-07T08:00:00Z",
        current: { profile: profileDocument() },
      },
    );
    expect(
      await screen.findByText("Another Me is updating your profile"),
    ).toBeVisible();
    expect(await screen.findByText("Existing personal profile")).toBeVisible();
  });
  it("filters a collection page by name", async () => {
    await setup("/t/tenant-northstar/library/wiki/projects");
    const search = await screen.findByRole("searchbox", {
      name: "Search projects",
    });
    expect(await screen.findByRole("link", { name: /alpha/ })).toBeVisible();
    fireEvent.change(search, { target: { value: "BET" } });
    expect(screen.queryByRole("link", { name: /alpha/ })).toBeNull();
    expect(screen.getByRole("link", { name: /beta/ })).toBeVisible();
    fireEvent.change(search, { target: { value: "gamma" } });
    expect(screen.getByText("No projects match “gamma”.")).toBeVisible();
  });
  it("explains an empty collection instead of an empty search", async () => {
    // The seeded pages are all Projects, so Topics has none yet.
    await setup("/t/tenant-northstar/library/wiki/topics");
    expect(
      await screen.findByRole("heading", {
        name: "Topics fill in as you work",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("searchbox")).toBeNull();
    // The Profile intro links the Wiki's guide; collections do not repeat it.
    expect(
      screen.queryByRole("link", { name: /How your Wiki learns/ }),
    ).toBeNull();
  });
  it.each(["projects", "topics", "contacts", "clients"])(
    "shows %s with Back and no directory",
    async (collection) => {
      await setup(`/t/tenant-northstar/library/wiki/${collection}`);
      expect(
        await screen.findByRole("link", { name: "Back to Wiki" }),
      ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki?tab=wiki");
      expect(
        screen.queryByRole("navigation", { name: "Wiki directory" }),
      ).toBeNull();
      expect(screen.queryByRole("link", { name: "Home" })).toBeNull();
    },
  );
  it("locks a collection through opening files until Back to Wiki", async () => {
    const { router } = await setup("/t/tenant-northstar/documents/beta");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(within(files).queryByRole("link", { name: "Home" })).toBeNull();
    fireEvent.click(await within(files).findByRole("link", { name: "alpha" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/documents\/alpha$/),
    );
    expect(
      screen.queryByRole("navigation", { name: "Wiki directory" }),
    ).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Projects files" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to Wiki" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/library/wiki",
      ),
    );
    expect(router.state.location.search).toBe("?tab=wiki");
    expect(
      screen.queryByRole("complementary", { name: "Wiki sidebar" }),
    ).toBeNull();
  });
  it("lists the open page's own collection after following a link", async () => {
    // A Session page sits outside the collections, so the root directory shows.
    const { router } = await setup(
      "/t/tenant-northstar/documents/alpha",
      undefined,
      { alpha: "sessions/2026-10-12/alpha.md" },
    );
    const directory = await screen.findByRole("navigation", {
      name: "Wiki directory",
    });
    fireEvent.click(within(directory).getByRole("link", { name: "Topics" }));
    // A link in a Topic then opens a Project page.
    await router.navigate("/t/tenant-northstar/documents/beta");
    const projects = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(within(projects).getByRole("link", { name: "beta" })).toBeVisible();
    expect(
      screen.queryByRole("navigation", { name: "Topics files" }),
    ).toBeNull();
  });
  it("persists Keep/Delete locally without deleting Documents", async () => {
    const { runtime, unmount, pages } = await setup(
      "/t/tenant-northstar/documents/alpha",
    );
    const keep = await screen.findByRole("button", { name: "Keep alpha" });
    await waitFor(() => expect(keep).toBeEnabled());
    fireEvent.click(keep);
    fireEvent.click(screen.getByRole("button", { name: "Delete beta" }));
    const files = screen.getByRole("navigation", { name: "Projects files" });
    expect(within(files).getByRole("link", { name: "alpha" })).toBeVisible();
    expect(within(files).queryByText("Kept")).toBeNull();
    expect(
      within(files).queryByRole("button", { name: "Keep alpha" }),
    ).toBeNull();
    expect(
      within(files).queryByRole("button", { name: "Delete alpha" }),
    ).toBeNull();
    expect(within(files).queryByRole("link", { name: "beta" })).toBeNull();
    expect(
      runtime.server.requestsTo("DELETE", "/v0/documents/{documentId}"),
    ).toHaveLength(0);
    expect(pages).toHaveLength(2);
    unmount();
    await setup("/t/tenant-northstar/documents/alpha");
    const restored = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(
      await within(restored).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
    expect(within(restored).queryByText("Kept")).toBeNull();
    expect(
      within(restored).queryByRole("button", { name: "Keep alpha" }),
    ).toBeNull();
    expect(
      within(restored).queryByRole("button", { name: "Delete alpha" }),
    ).toBeNull();
    expect(
      within(
        screen.getByRole("navigation", { name: "Projects files" }),
      ).queryByRole("link", { name: "beta" }),
    ).toBeNull();
  });
  it("filters hidden graph nodes and all their links without mutating the graph", () => {
    const result = filterWikiGraph(graph, {
      [wikiPageKey("projects/alpha.md")]: "delete",
    });
    expect(result.nodes.map((node) => node.id)).toEqual(["projects/beta"]);
    expect(result.edges).toEqual([]);
    expect(result.nodes[0]!.links).toEqual([]);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges).toHaveLength(1);
  });
});
