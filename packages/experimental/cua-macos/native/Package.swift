// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "DSHCUANative",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "dsh-cua-native", targets: ["CuaNative"])],
    targets: [
        .executableTarget(name: "CuaNative"),
    ],
    swiftLanguageModes: [.v6]
)
