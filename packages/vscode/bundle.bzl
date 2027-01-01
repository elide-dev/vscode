"""Elide bundles with the stable filenames consumed by VS Code and the integration runner."""

load("@aspect_rules_js//js:defs.bzl", "js_run_binary")
load("@rules_elide//elide:defs.bzl", "elide_js_bundle")

def extension_bundle(name, entry_point, output, srcs, npm = [], external = [], format = "cjs", source_map = False, testonly = False):
    """Bundle a Node entry point and publish it at the path used by the extension."""
    bundle = name + "_elide"
    elide_js_bundle(
        name = bundle,
        entry_point = entry_point,
        srcs = srcs,
        data = ["tsconfig.json", "//:tsconfig_base", "//packages/core:tsconfig"],
        npm = npm,
        platform = "node",
        format = format,
        external = external,
        minify = False,
        sourcemap = "external" if source_map else "none",
        testonly = testonly,
    )
    stem = entry_point.split("/")[-1].rsplit(".", 1)[0]
    filename = stem + (".cjs" if format == "cjs" else ".js")
    js_run_binary(
        name = name,
        srcs = [":" + bundle],
        outs = [output] + ([output + ".map"] if source_map else []),
        args = [bundle + ".dist/" + filename, output, native.package_name()],
        chdir = native.package_name(),
        tool = ":stage_bundle",
        testonly = testonly,
    )
