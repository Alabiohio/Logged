# SDK compatibility

The REST API remains the language-independent compatibility layer. SDK status
below distinguishes source availability from a tested or published release.

| Language/platform | REST API | Official SDK | v2 support | Framework/platform notes |
| --- | --- | --- | --- | --- |
| JavaScript / TypeScript | Yes | npm: `@oheoco/logged` | Preview; v1 remains the default | Browser capture uses restricted browser credentials. |
| Python | Yes | Source package in [`packages/python`](../packages/python); not published | Implemented; fixture and client tests pass | Django, Flask, and FastAPI examples; framework runtime smoke tests pending. |
| Go | Yes | Source package in [`packages/go`](../packages/go); not published | Implemented; `go test ./...`, `go test -race ./...`, `go vet ./...`, and `gofmt` pass | Standard-library transport; no framework-specific adapters. |
| PHP | Yes | Source package in [`packages/php`](../packages/php); not published | Implemented; tests authored, PHP runtime tests pending | Synchronous client; PHP's standard runtime has no background flush timer. |
| Java / Kotlin | Yes | Source package in [`packages/java-kotlin`](../packages/java-kotlin); not published | Implemented; tests authored, Gradle/JVM verification pending | Kotlin/JVM client with Java example; JDK 17+. |
| C# / .NET | Yes | Source package in [`packages/dotnet`](../packages/dotnet); not published | Implemented; tests authored, .NET build/run pending | .NET 8 client with ASP.NET Core example. |
| Ruby | Yes | Source package in [`packages/ruby`](../packages/ruby); not published | Implemented; tests authored, Ruby runtime tests pending | Standard-library client with Rails initialization example. |
| Rust | Yes | No official SDK | REST only | Not yet prioritized. |
| Swift / Apple | Yes | Source package in [`packages/swift`](../packages/swift); not published | Relay-based client and lifecycle tests authored; Swift verification pending | No Logged server key in the app; app-provided sender must use an authenticated relay. |
| Dart / Flutter | Yes | Source package in [`packages/dart`](../packages/dart); not published | Relay-based client and lifecycle tests authored; Dart verification pending | No Logged server key in the app; app-provided sender must use an authenticated relay. |
| React Native | Yes | No dedicated adapter | Evaluation documented; runtime verification pending | Use an authenticated backend relay; browser credentials are not native-app credentials. |
| Deno, Bun, Cloudflare Workers | Yes | Existing JavaScript SDK; no runtime-specific package | Source-level fit and examples documented; runtime verification pending | Keep server keys in runtime secrets; explicitly flush within request lifecycle. |

“REST only” means the canonical HTTP endpoint can be used without a language
SDK; it does not imply a language-specific package or framework integration.
Do not treat an unpublished source package as a supported registry release.

## Conformance and support policy

Official SDKs are expected to follow the common v2 contract and run the shared
fixtures under [`conformance/v2`](../conformance/v2/README.md). Release support
is only promoted after the package's tests, a real HTTP smoke test against a
local or hosted-compatible endpoint, and the release workflow have passed.
Current verification gaps are intentionally called out in the table rather
than reported as complete.

See the [official SDK governance and contribution requirements](sdk-governance.md)
before proposing a package or changing contract behavior.
