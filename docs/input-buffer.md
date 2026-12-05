# Remembering action presses

Attach `actions.Buffer` to the same `Ticks` your simulation reads. It remembers
each action's latest unconsumed press, so an early press can act on a later
step:

```go
ticks := actions.NewTicks(actionMap, actions.TickOptions{})
buffer := actions.NewBuffer(ticks, runtime.FixedStep())
// Once per simulation step, after the frame's actionMap.Update:
ticks.Tick()
if canAct && buffer.Buffered("confirm", 100*time.Millisecond) {
    buffer.Consume("confirm")
    act()
}
```

`BufferedTicks(name, n)` checks the last `n` fixed steps, including the pressing
step at age zero. `Buffered(name, duration)` checks `age * fixedStep < duration`;
the boundary is strict. The step is a `time.Duration`, which truncates
`1s/60` to 16666666 ns, so `Buffered(name, 100*time.Millisecond)` at 60 Hz
accepts ages 0 to 6, which is 7 steps (age 6 is 99999996 ns, under 100 ms). Use
`BufferedTicks` for an exact count. Drawn frames do not age a press. Zero or negative
windows never match. The constructor requires a positive configured step.

Held levels and repeats do not refresh a press; a new press or `Ticks.Pulse`
does. `Consume` prevents the same press acting again, and `Clear` forgets every
press. A canceled release clears that action; `Ticks.Clear` clears all attached
buffers. `Detach` clears a buffer and stops it hearing ticks. The buffer and
its `Ticks` are used on one goroutine.

The character controller keeps its separate level-based jump buffer. It
refreshes while Jump is held and checks the remaining time before decrementing;
those semantics differ from an action press with a strict age window.
