// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "Piglet",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "StripCore"),
        .executableTarget(name: "Piglet", dependencies: ["StripCore"]),
        .testTarget(name: "StripCoreTests", dependencies: ["StripCore"]),
    ]
)
