# Working on Sendie

Read the [repository atlas](docs/repo-atlas.md) for the room action you are changing. Run its focused check and update the corresponding row when ownership or behavior changes. Protocol and privacy claims belong in the [threat model](docs/threat-model.md). Use Node 24 and the .NET SDK selected by global.json. Keep real invites, credentials and operator data out of patches and fixtures.

For stateful changes, use the [room-transition review recipe](tests/browser/README.md#reviewing-a-room-transition). Use the [PR and handoff format](.github/pull_request_template.md) to identify the tested revisions, evidence and next action. A review, implementation, publication and deployment are separate scopes; do not infer permission for the next one.
