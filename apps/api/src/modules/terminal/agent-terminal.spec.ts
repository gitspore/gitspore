import { getDefaultShell } from "@/common/shell";
import { AgentTerminal, type AgentTerminalOptions } from "./agent-terminal";

import { TerminalError } from "./terminal-error";
import { FakePty } from "../../../test/fake-pty";

// Unix unless a test says otherwise: the shell types the command there.
const OPTIONS: AgentTerminalOptions = {
  cwd: "/repo/spore-42",
  command: "claude",
  args: [],
  platform: "linux",
};

function fakeViewer() {
  return { onData: jest.fn(), onExit: jest.fn() };
}

describe("AgentTerminal", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("starts the default shell in the cwd as a 256-color, true-color terminal", () => {
    const pty = new FakePty();
    const spawnPty = jest.fn(() => pty);

    new AgentTerminal(spawnPty, {
      cwd: "/repo/spore-42",
      command: "claude",
      args: [],
      platform: "linux",
    });

    expect(spawnPty).toHaveBeenCalledWith(
      getDefaultShell("linux"),
      [],
      expect.objectContaining({
        name: "xterm-256color",
        cwd: "/repo/spore-42",
        env: expect.objectContaining({
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        }),
      }),
    );
  });

  it("types the command line into the shell", () => {
    const pty = new FakePty();

    new AgentTerminal(() => pty, {
      cwd: "/repo/spore-42",
      command: "claude",
      args: ["--model=opus", ".gitspore/prompt-42.md"],
      platform: "linux",
    });

    expect(pty.write).toHaveBeenCalledWith(
      "claude --model=opus .gitspore/prompt-42.md\r",
    );
  });

  it("hands the command line to PowerShell on Windows instead of typing it", () => {
    const pty = new FakePty();
    const spawnPty = jest.fn(() => pty);

    new AgentTerminal(spawnPty, {
      ...OPTIONS,
      args: ["--permission-mode", "plan"],
      platform: "win32",
    });

    expect(spawnPty).toHaveBeenCalledWith(
      "powershell.exe",
      [
        "-NoExit",
        "-Command",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); claude --permission-mode plan",
      ],
      expect.anything(),
    );
    expect(pty.write).not.toHaveBeenCalled();
  });

  it.each([
    "two words",
    "a;b",
    "$HOME",
    "`id`",
    "'x'",
    '"x"',
    "a\\b",
    "@x",
    "",
  ])("refuses the argument %p before starting anything", (arg) => {
    const spawnPty = jest.fn(() => new FakePty());

    expect(
      () =>
        new AgentTerminal(spawnPty, {
          cwd: "/repo/spore-42",
          command: "claude",
          args: [arg],
        }),
    ).toThrow(TerminalError);
    expect(spawnPty).not.toHaveBeenCalled();
  });

  it("returns the scrollback from attach, then sends live output", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    pty.output("before");
    jest.advanceTimersByTime(16);

    const viewer = fakeViewer();
    const scrollback = terminal.attach("session-1", viewer);
    pty.output("after");
    jest.advanceTimersByTime(16);

    expect(scrollback).toBe("before");
    expect(viewer.onData.mock.calls).toEqual([["after"]]);
  });

  it("returns an empty scrollback to a viewer who attaches before any output", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);

    const viewer = fakeViewer();
    const scrollback = terminal.attach("session-1", viewer);
    pty.output("hello");
    jest.advanceTimersByTime(16);

    expect(scrollback).toBe("");
    expect(viewer.onData.mock.calls).toEqual([["hello"]]);
  });

  it("stops sending to a detached viewer, but keeps the PTY running", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    const viewer = fakeViewer();
    terminal.attach("session-1", viewer);

    terminal.detach("session-1");
    pty.output("later");
    jest.advanceTimersByTime(16);

    expect(viewer.onData).not.toHaveBeenCalled();
    expect(pty.kill).not.toHaveBeenCalled();

    expect(terminal.attach("session-2", fakeViewer())).toBe("later");
  });

  it("passes a viewer's input to the PTY unchanged", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);

    terminal.write("ls\r");
    terminal.write("\x03");

    expect(pty.write).toHaveBeenNthCalledWith(2, "ls\r");
    expect(pty.write).toHaveBeenNthCalledWith(3, "\x03");
  });

  it("resizes the PTY to the size the last viewer asked for", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);

    terminal.resize(120, 40);
    terminal.resize(100, 30);

    expect(pty.resize).toHaveBeenCalledTimes(2);
    expect(pty.resize).toHaveBeenLastCalledWith(100, 30);
  });

  it("nudges full-screen programs to redraw after an attach", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    terminal.resize(100, 30);
    pty.resize.mockClear();

    terminal.attach("session-1", fakeViewer());
    expect(pty.resize.mock.calls).toEqual([[101, 30]]);

    jest.advanceTimersByTime(50);
    expect(pty.resize.mock.calls).toEqual([
      [101, 30],
      [100, 30],
    ]);
  });

  it("keeps a resize that arrives during the nudge", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);

    terminal.attach("session-1", fakeViewer());
    terminal.resize(120, 40);
    jest.advanceTimersByTime(50);

    expect(pty.resize).toHaveBeenLastCalledWith(120, 40);
  });

  it("sends pending output, then the exit code, to every viewer", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    const first = fakeViewer();
    const second = fakeViewer();
    terminal.attach("session-1", first);
    terminal.attach("session-2", second);

    pty.output("Done.");
    pty.exit(3);

    for (const viewer of [first, second]) {
      expect(viewer.onData).toHaveBeenCalledWith("Done.");
      expect(viewer.onExit).toHaveBeenCalledWith(3);
      expect(viewer.onData.mock.invocationCallOrder[0]).toBeLessThan(
        viewer.onExit.mock.invocationCallOrder[0],
      );
    }
  });

  it("leaves the PTY alone after it exited", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    terminal.attach("session-1", fakeViewer());
    pty.exit(0);
    pty.resize.mockClear();
    pty.write.mockClear();

    jest.advanceTimersByTime(50);
    terminal.resize(100, 30);
    terminal.write("ls\r");

    expect(pty.resize).not.toHaveBeenCalled();
    expect(pty.write).not.toHaveBeenCalled();
  });

  it("ignores a resize the PTY refuses because its shell just exited", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    terminal.attach("session-1", fakeViewer());
    pty.resize.mockImplementation(() => {
      throw new Error("Cannot resize a pty that has already exited");
    });

    expect(() => jest.advanceTimersByTime(50)).not.toThrow();
  });

  it("tells its owner the exit code after the viewers", () => {
    const pty = new FakePty();
    const onExit = jest.fn();
    const terminal = new AgentTerminal(() => pty, OPTIONS, onExit);
    const viewer = fakeViewer();
    terminal.attach("session-1", viewer);

    pty.exit(3);

    expect(onExit).toHaveBeenCalledWith(3);
    expect(viewer.onExit.mock.invocationCallOrder[0]).toBeLessThan(
      onExit.mock.invocationCallOrder[0],
    );
  });

  it("releases the PTY after the shell exits on Windows", () => {
    const pty = new FakePty();
    new AgentTerminal(() => pty, { ...OPTIONS, platform: "win32" });

    pty.exit(0);

    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("leaves an exited PTY alone on Unix", () => {
    const pty = new FakePty();
    new AgentTerminal(() => pty, { ...OPTIONS, platform: "linux" });

    pty.exit(0);

    expect(pty.kill).not.toHaveBeenCalled();
  });

  describe("exec mode", () => {
    const EXEC: AgentTerminalOptions = { ...OPTIONS, mode: "exec" };
    // A space in the path is the normal case for npm's global folder.
    const CMD = "C:\\Users\\a b\\AppData\\Roaming\\npm\\claude.cmd";

    it("starts the program itself, without a shell", () => {
      const pty = new FakePty();
      const spawnPty = jest.fn(() => pty);

      new AgentTerminal(spawnPty, { ...EXEC, args: ["--session-id", "abc"] });

      expect(spawnPty).toHaveBeenCalledWith(
        "claude",
        ["--session-id", "abc"],
        expect.objectContaining({
          name: "xterm-256color",
          cwd: "/repo/spore-42",
          env: expect.objectContaining({
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
          }),
        }),
      );
      expect(pty.write).not.toHaveBeenCalled();
    });

    it("passes arguments unchanged that the shell mode refuses", () => {
      const spawnPty = jest.fn(() => new FakePty());
      const args = ['Don\'t merge $HOME; `id` "x"', "two words", ""];

      new AgentTerminal(spawnPty, { ...EXEC, args });

      expect(spawnPty).toHaveBeenCalledWith("claude", args, expect.anything());
    });

    it("starts claude.exe directly on Windows, with an argument array", () => {
      const spawnPty = jest.fn(() => new FakePty());
      const exe = "C:\\Users\\a b\\.local\\bin\\claude.exe";
      const args = ["--session-id", "abc", "two words"];

      new AgentTerminal(spawnPty, {
        ...EXEC,
        platform: "win32",
        command: exe,
        args,
      });

      expect(spawnPty).toHaveBeenCalledWith(exe, args, expect.anything());
    });

    it.each([CMD, CMD.toUpperCase()])(
      "starts %s through cmd.exe, as one command line in an outer pair of quotes",
      (command) => {
        const spawnPty = jest.fn(() => new FakePty());

        new AgentTerminal(spawnPty, {
          ...EXEC,
          platform: "win32",
          command,
          args: ["--session-id", "abc", "Read the task. Don't merge."],
        });

        expect(spawnPty).toHaveBeenCalledWith(
          "cmd.exe",
          `/d /s /c ""${command}" "--session-id" "abc" "Read the task. Don't merge.""`,
          expect.anything(),
        );
      },
    );

    it.each(["&", "|", "<", ">", "^", "%", '"'])(
      "refuses %p in an argument of claude.cmd before starting anything",
      (char) => {
        const spawnPty = jest.fn(() => new FakePty());

        expect(
          () =>
            new AgentTerminal(spawnPty, {
              ...EXEC,
              platform: "win32",
              command: CMD,
              args: [`a${char}b`],
            }),
        ).toThrow(TerminalError);
        expect(spawnPty).not.toHaveBeenCalled();
      },
    );

    it.each(["win32", "linux"] as const)(
      "does not refuse those characters when no cmd.exe is involved (%s)",
      (platform) => {
        const spawnPty = jest.fn(() => new FakePty());
        const args = ['a & b | c < d > e ^ f % g "h"'];

        expect(
          () =>
            new AgentTerminal(spawnPty, {
              ...EXEC,
              platform,
              command: "claude",
              args,
            }),
        ).not.toThrow();
        expect(spawnPty).toHaveBeenCalledWith(
          "claude",
          args,
          expect.anything(),
        );
      },
    );

    it("tells its owner the exit code of the program itself", () => {
      const pty = new FakePty();
      const onExit = jest.fn();
      new AgentTerminal(() => pty, EXEC, onExit);

      pty.exit(7);

      expect(onExit).toHaveBeenCalledWith(7);
    });

    it("releases the PTY after the program exits on Windows", () => {
      const pty = new FakePty();
      new AgentTerminal(() => pty, { ...EXEC, platform: "win32" });

      pty.exit(0);

      expect(pty.kill).toHaveBeenCalledTimes(1);
    });
  });
});

describe("kill", () => {
  it("kills the PTY", async () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);

    await terminal.kill();

    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("ends the process tree first, then the PTY", async () => {
    const pty = new FakePty();
    const killTree = jest.fn(async () => {
      expect(pty.kill).not.toHaveBeenCalled();
    });
    const terminal = new AgentTerminal(() => pty, {
      ...OPTIONS,
      platform: "win32",
      killTree,
    });

    await terminal.kill();

    expect(killTree).toHaveBeenCalledWith(pty.pid, "win32", undefined);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  // Windows hands out a pid again at once, so kill() checks the start time.
  describe("start time on Windows", () => {
    function windowsTerminal(started: (seen: number) => number) {
      const pty = new FakePty();
      pty.pid = 4242;
      const killTree = jest.fn(async () => {});
      const startedAt = jest.fn(async () => started(Date.now()));
      const terminal = new AgentTerminal(() => pty, {
        ...OPTIONS,
        platform: "win32",
        killTree,
        startedAt,
      });
      return { pty, killTree, startedAt, terminal };
    }

    it("looks it up at the first output and passes it to killTree", async () => {
      const { pty, killTree, startedAt, terminal } = windowsTerminal(
        (seen) => seen - 50,
      );

      pty.output("PS C:\\repo> ");
      pty.output("more");
      await terminal.kill();

      expect(startedAt).toHaveBeenCalledTimes(1);
      expect(startedAt).toHaveBeenCalledWith(4242, "win32");
      expect(killTree).toHaveBeenCalledWith(4242, "win32", expect.any(Number));
    });

    it("passes none when the pid belongs to a process that started later", async () => {
      const { pty, killTree, terminal } = windowsTerminal(
        (seen) => seen + 5_000,
      );

      pty.output("x");
      await terminal.kill();

      expect(killTree).toHaveBeenCalledWith(4242, "win32", undefined);
    });

    it("waits for output that comes with a pid", async () => {
      const { pty, startedAt } = windowsTerminal((seen) => seen);
      pty.pid = 0;

      pty.output("ConPTY's first bytes");
      expect(startedAt).not.toHaveBeenCalled();

      pty.pid = 4242;
      pty.output("the program's output");
      expect(startedAt).toHaveBeenCalledWith(4242, "win32");
    });

    it("is not looked up on Unix", async () => {
      const pty = new FakePty();
      pty.pid = 4242;
      const startedAt = jest.fn(async () => 1);
      new AgentTerminal(() => pty, {
        ...OPTIONS,
        killTree: async () => {},
        startedAt,
      });

      pty.output("$ ");

      expect(startedAt).not.toHaveBeenCalled();
    });
  });

  it("ends the tree once when kill comes again before it is done", async () => {
    const pty = new FakePty();
    const killTree = jest.fn(async () => {});
    const terminal = new AgentTerminal(() => pty, { ...OPTIONS, killTree });

    await Promise.all([terminal.kill(), terminal.kill()]);

    expect(killTree).toHaveBeenCalledTimes(1);
    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("leaves the PTY alone when the process exited during the tree kill", async () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, {
      ...OPTIONS,
      killTree: async () => pty.exit(0),
    });

    await terminal.kill();

    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("does nothing once the PTY has exited", () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, {
      ...OPTIONS,
      platform: "linux",
    });
    pty.exit(0);

    terminal.kill();

    expect(pty.kill).not.toHaveBeenCalled();
  });

  it("ignores a kill the PTY refuses because the process just exited", async () => {
    const pty = new FakePty();
    const terminal = new AgentTerminal(() => pty, OPTIONS);
    pty.kill.mockImplementation(() => {
      throw new Error("Process already exited");
    });

    await expect(terminal.kill()).resolves.toBeUndefined();
  });
});
