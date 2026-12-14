# Provenance of mcp_publisher_bodies.json

- source: galvanic/test/fixtures/mcp_publisher_bodies.json
- generator: galvanic/test/core/services/mqtt/mcp_publisher_fixture_test.dart (run with --dart-define=GW_WRITE_MCP_FIXTURE=true)
- app commit: 966e34eb (2026-12-14), plus the generator test and the fixture, not yet committed in the app
- copied: 2026-12-14
- sha256: abe014fc500b7271c861d4f68211b5ca48fc902b812110a1cb9064ba8debbceb

The file is an exact copy; it is not edited here. A change of any app publisher it pins fails the
app test until the fixture is regenerated, and the regenerated file fails FX0 here until it is
copied again.
