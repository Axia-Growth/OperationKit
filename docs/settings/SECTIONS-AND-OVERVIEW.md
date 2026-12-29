# Settings: sections and Overview (obj 904936)

Settings had 12 tabs in one row and opened on API & MCP. It now opens on an
Overview, and the tabs are grouped into four sections. Grouping is navigation
only: every tab keeps its content and its address.

## The map

| Section | Tabs (address) | Who sees it |
|---|---|---|
| Overview | `/settings` | everyone |
| Connections | API & MCP (`/settings/api-mcp`), Integrations (`/settings/integrations`), Secrets (`/settings/secrets`) | everyone |
| Connections | Email (`/settings/email`), Notifications (`/settings/notifications`) | admin |
| Team | Workspaces (`/settings/workspaces`) | admin |
| Automation | Models (`/settings/models`), Full Auto (`/settings/full-auto`), Browser (`/settings/browser`), Knowledge search (`/settings/knowledge-search`) | admin |
| Appearance | Branding (`/settings/branding`) | admin |
| Appearance | Phone app (`/settings/phone-app`) | everyone |

The one source for this is `app/client/src/components/settings/settingsSections.ts`.
To add a tab: add its route in `App.tsx`, its loader in `settingsTabPreload.ts`
and one entry in a section there (`adminOnly: true` for an admin tab), then run
`npm run gen:app-map --workspace=client`.

## Rules the page keeps

- A section with no tab the person may open is not shown, on the section row or
  on the Overview. A member sees Overview, Connections and Appearance.
- An address that is not a tab, or a tab the person may not open, goes to the
  Overview (`/settings`). It used to go to the first tab.
- Old bookmarks still work: `/settings/you` and `/settings/account` open API &
  MCP, `/settings/connectors` opens Integrations, `/settings/seats` opens Models,
  `/settings/org` opens Workspaces, `/settings/test-credentials` opens Secrets.
- A section link opens the first tab of that section.

## Overview

One card per section: what is in it, a link to each tab, and a status where one
existing request answers it (Email set up or not, MCP sign-in on or off, Full
Auto on for how many bots). A status that cannot be read is left out. No setting
lives on the Overview.

## Autonomy links

How much an agent does by itself is set in three places. They are not moved;
each one links to the other two (`AutonomyLinks.tsx`), and the Overview lists
all three for an admin:

| Place | Where |
|---|---|
| Full Auto | Settings, Automation, Full Auto (`/settings/full-auto`) |
| Per agent: autonomy level | Agent setup, open an agent, Settings, Autonomy (`/agents`) |
| Per workspace: queue auto-start | Automations, System, Queue auto-start (`/jobs#queue-auto-start`) |

## MCP sign-in (OAuth) off

`GET /api/oauth/status` tells any signed-in person whether MCP OAuth is on. API
& MCP asks it first and does not request `/api/oauth/grants` while it is off (that
route answers 404 while off). See `docs/wiki/MCP-OAuth.md`.
