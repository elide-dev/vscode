"""Run project maintenance commands using the same distribution as the bundler."""

_TYPE = Label("@rules_elide//elide:toolchain_type")

def _workspace_elide(ctx):
    tool = ctx.toolchains[_TYPE].elide_info
    launcher = ctx.actions.declare_file(ctx.label.name + ".sh")
    ctx.actions.write(launcher, """#!/bin/sh
set -eu
elide="$PWD/{binary}"
cd "${{BUILD_WORKSPACE_DIRECTORY:?Use bazel run}}"
exec "$elide" "$@"
""".format(binary = tool.binary.short_path), is_executable = True)
    files = depset([tool.binary], transitive = [tool.web_tool_files, tool.compile_tool_files, tool.runtime_tool_files])
    return [DefaultInfo(executable = launcher, runfiles = ctx.runfiles(transitive_files = files))]

workspace_elide = rule(
    implementation = _workspace_elide,
    executable = True,
    toolchains = [_TYPE],
)
