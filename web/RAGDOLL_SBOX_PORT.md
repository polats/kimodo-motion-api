# Porting the s&box ragdoll feel to the web (active ragdoll)

How the Three.js + Rapier ragdoll in this app was brought closer to how
**s&box** ragdolls behave. This documents the investigation, the core design
decision, the exact code that changed, how to tune it, and how it was verified.

If you just want the day-to-day ragdoll reference, see [`RAGDOLL.md`](./RAGDOLL.md).
This doc is specifically about the *active ragdoll* port.

---

## 1. The goal

s&box ragdolls feel "alive": when a character goes limp it doesn't just drop
like a sack — it sags, staggers, resists gravity and settles. We wanted that
quality for the capsule ragdoll in `web/src/ragdoll.js`, driven on the same
character we ship to kimodo-zerogpu (the s&box Citizen retargeted through UniRig
to the kimodo 22-joint skeleton, `unirig_citizen.glb`).

## 2. What makes s&box satisfying (investigation)

Source: `sbox-public` engine (`Sandbox.Engine`). The relevant pieces:

- **Per-bone physics bodies** with ball / hinge / fixed joints
  (`ModelPhysics.PhysicsCreate.cs`), with **swing (cone) + twist limits** on
  the ball joints.
- **Active ragdoll** — the load-bearing idea. Joints aren't passive
  constraints; they run **spring/PD motors toward the animation pose**:
  - `HingeJoint` / `BallJoint`: `SetAngularSpring(target, frequency, dampingRatio)`,
    `SetTargetRotation(...)` (`Joint/*.cs`, `ControlJoint.cs`).
  - A keyframed root + dynamic children hybrid
    (`SkinnedModelRenderer.PhysicsBones.cs`).
- **High substep count** — `world.Step(now, dt, 64)` — for stable, stiff joints.
- **Critical damping** (`dampingRatio` ≈ 1.0) so the springs settle without
  wobble.

The takeaway: the "satisfying" feel is **not** passive physics + tuning. It's a
per-joint controller that continuously pulls each limb toward a target pose
while still yielding to gravity and collisions. A `muscleStrength` of 0 is a
dead ragdoll; turning it up makes the body fight to hold its pose.

## 3. The constraint that shaped the port

Rapier's **JavaScript** bindings (`@dimforge/rapier3d-compat` 0.19) expose
joint motors and limits **only on single-axis joints**:

```
UnitImpulseJoint (← Revolute, Prismatic):  setLimits, configureMotorPosition,
                                           configureMotorVelocity, configureMotorModel
SphericalImpulseJoint:  (no motor / no limit methods)
GenericImpulseJoint:    (no motor / no limit methods)
```

So s&box's `SetTargetRotation` on a 3-DoF ball joint has **no direct JS
equivalent**. We can't spring a spherical joint toward a target orientation
through the joint API.

## 4. The port: a per-body angular PD controller

Instead of driving the *joints*, we drive the *bodies*. Each physics frame,
for every driven body we apply a torque that pulls its orientation toward a
target orientation — a classic angular PD (proportional-derivative)
controller. This reproduces s&box's per-joint spring on all three rotational
DoF, on top of the existing spherical/hinge joint topology, with a single
global stiffness knob.

`Ragdoll.applyDrive(dt)` in `src/ragdoll.js`, per body:

```
qErr   = targetQ * currentQ⁻¹          // shortest-arc rotation error (world)
e      = axisAngle(qErr)               // error as a rotation vector (rad)
w      = body.angvel()                 // current angular velocity (world)
acc    = kp * e − kd * w               // PD acceleration  (rotate into body-local)
impulse = I_principal ⊙ acc * dt       // scale by the body's principal inertia
body.applyTorqueImpulse(impulse, true) // rotate impulse back to world, apply
```

Mapping to s&box's spring parameters:

| s&box                    | here                                             |
|--------------------------|--------------------------------------------------|
| `frequency` (Hz)         | `muscleStrength · MUSCLE_MAX_FREQ`, `ω = 2πf`     |
| spring stiffness         | `kp = ω²`                                         |
| `dampingRatio` ζ         | `muscleDamping` (default 1.0 = critical)          |
| damping                  | `kd = 2ζω`                                        |
| acceleration-based motor | scale impulse by `principalInertia()` → uniform stiffness across big/small bones |
| 64 substeps              | `world.numSolverIterations = 12` (substep analog) |

Scaling by each body's principal inertia is what makes the controller
**acceleration-based**: the felt stiffness (the spring frequency) is the same
for a heavy thigh and a light hand, instead of over-driving small parts.

### Target = the held pose

The PD target is captured at `activate()` from each body's current world
orientation — i.e. the pose the character was in when it went limp. The muscles
then fight to hold *that* pose. At `muscleStrength = 0` there is no torque and
it's a pure passive ragdoll; at `1.0` it holds the pose stiffly.

(Continuously following a *playing* animation — s&box's full keyframed-root
model — is a future extension; see §8. The animation is paused while
ragdolling here, so a held-pose target matches what's on screen.)

## 5. Lifecycle (kinematic → dynamic → muscles)

The capsule `Ragdoll` now uses the same kinematic-to-dynamic switch the
`BlockRagdoll` pioneered, so it inherits **momentum transfer**, and adds the
muscle drive on top:

```
build         bodies = KinematicPositionBased, activated = false
each frame    pushKinematic()  → bodies track the animated bones (Rapier
                                 measures their velocity)
activate()    setBodyType(Dynamic) + captureTarget()   ← momentum carries over
each substep  applyDrive(dt)   → PD muscle torque toward the captured pose
              world.step()
              _sync()          → write body transforms back onto the bones
deactivate()  restore snapshot, back to Kinematic, muscles off
```

`applyDrive` is registered in a module-level `preStepFns` list and runs **before
each `world.step()`** inside the fixed-timestep loop in `stepPhysics()`, so the
controller runs once per physics substep, not once per render frame.

## 6. What changed in the code

`src/ragdoll.js`
- `preStepFns` array + a pre-step hook inside `stepPhysics()`'s fixed loop.
- `initPhysics()`: `world.numSolverIterations = 12`.
- `RAGDOLL_DEFAULTS`: added `tracking`, `activeDrive`, `muscleStrength` (0.6),
  `muscleDamping` (1.0).
- Constants: `ACTIVE_ANGULAR_DAMPING = 1.0`, `ACTIVE_LINEAR_DAMPING = 0.2`,
  `MUSCLE_MAX_FREQ = 9.0`.
- `Ragdoll`:
  - builds **kinematic** bodies when `tracking` (damping deferred to activate,
    so kinematic velocity isn't bled away before momentum transfer);
  - when `activeDrive`, the torso is left **free to flex** (the old `rigidTorso`
    fixed-joint hack only existed to fake cone limits — the muscles do that job
    now); bodies on fixed joints are flagged `driven = false` so the PD doesn't
    fight a rigid constraint;
  - new methods: `pushKinematic`, `captureTarget`, `setStrength`, `activate`,
    `deactivate`, `applyDrive`, `_refreshSnapshots`;
  - registers/unregisters its pre-step drive fn (cleanup in `dispose`).

`src/main.js`
- `setupBlockTracking` → `setupTracking`, builds `Ragdoll` **or** `BlockRagdoll`
  by impl; both now use the kinematic-tracking lifecycle.
- The Ragdoll button routes **both** impls through the same
  `activate`/`deactivate` toggle (the capsule's old build-on-click path is gone).
- Live **muscle slider** wiring: `#rd-muscle` `input` → `currentRagdoll.setStrength()`.

`index.html`
- `#row-ragdoll`: `active drive (muscles)` checkbox (`#rd-active-drive`) and a
  live `muscle` range slider (`#rd-muscle`, 0–1).

## 7. Tuning

Live, while ragdolling: the **muscle** slider (`#rd-muscle`).
- `0.0` → limp passive ragdoll
- `~0.4–0.6` → sags / staggers / resists (the satisfying middle)
- `~0.9–1.0` → stiffly holds the pose

In `src/ragdoll.js` if you need more range:
- `MUSCLE_MAX_FREQ` (9 Hz) — stiffness ceiling. Raise for a tighter standing
  hold; lower if it buzzes or explodes.
- `muscleDamping` (1.0) — raise toward 1.5 to kill wobble, lower for springier
  overshoot.
- `world.numSolverIterations` (12) — raise if joints feel loose/stretchy under
  high strength.

## 8. Verification

Because the app's character GLBs and motions come from the Python backend
(`localhost:7862`), there's a backend-free headless harness:

```
cd web && node scripts/ragdoll_headless_demo.mjs   # writes scripts/ragdoll_demo.gif
```

It imports the **real** `ragdoll.js` (so it exercises the actual build +
`applyDrive`), runs a standing humanoid at three strengths, and renders the
result side-by-side to an animated GIF. Measured head height after ~2.5 s of
simulation from the same T-pose release:

| muscleStrength | head Y (start → end) | behavior            |
|----------------|----------------------|---------------------|
| 0.0            | 1.58 → 0.04 m        | collapses (passive) |
| 0.5            | 1.58 → 0.34 m        | buckles partway     |
| 1.0            | 1.58 → 1.00 m        | holds upright       |

Clean monotonic limp→active response.

## 9. Limitations & next steps

- **No true cone/twist limits.** Rapier-JS spherical joints can't take limits;
  the PD spring approximates them softly. Hard anatomical limits would need
  decomposing ball joints into stacked revolute joints with motors.
- **Held-pose target, not animation-follow.** s&box drives toward a *playing*
  animation (keyframed root + dynamic children). Here the target is frozen at
  activation. Following a live animation would mean keeping the mixer running
  during ragdoll and feeding per-frame target orientations into `captureTarget`.
- **Single global strength.** s&box can vary stiffness per joint/bone group
  (stiff spine, loose wrists). `muscleStrength` is currently global; per-bone
  scaling is a straightforward extension on the `driven` records.
- **Porting to kimodo-zerogpu.** That viewer is an `srcdoc` string in `app.py`
  with no physics. Bringing this over means adding Rapier + this ragdoll module
  to the embedded viewer and hooking it into its `tick()` loop.
