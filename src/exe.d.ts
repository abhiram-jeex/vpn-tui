// `import … with { type: "file" }`: the path of the embedded file.
declare module "*.exe" {
  const path: string;
  export default path;
}
