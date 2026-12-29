// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LoggedMobile",
    platforms: [
        .iOS(.v15),
        .macOS(.v12),
    ],
    products: [
        .library(name: "LoggedMobile", targets: ["LoggedMobile"]),
    ],
    targets: [
        .target(name: "LoggedMobile"),
        .testTarget(name: "LoggedMobileTests", dependencies: ["LoggedMobile"]),
    ]
)
