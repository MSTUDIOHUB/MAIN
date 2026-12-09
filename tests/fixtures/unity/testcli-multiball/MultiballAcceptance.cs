#if UNITY_EDITOR
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using NUnit.Framework;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.LowLevel;
using UnityEngine.SceneManagement;
using UnityEngine.TestTools;
using UnityEngine.UI;
using Random = UnityEngine.Random;

namespace TestCliComparison
{
    public sealed class MultiballAcceptance
    {
        private const string ScenePath = "Assets/Scenes/Breakout.unity";
        private const float LossY = -8f;
        private const int MaxBrickTrials = 24;

        private Scene priorScene;
        private Scene breakoutScene;
        private Keyboard keyboard;
        private InputSettings.EditorInputBehaviorInPlayMode priorEditorInputBehavior;
        private InputSettings.BackgroundBehavior priorBackgroundBehavior;
        private Random.State randomState;
        private GameObject originalBall;
        private GameObject paddle;
        private GameObject lastDrop;
        private int originalBrickCount;
        private string originalScore;

        [UnitySetUp]
        public IEnumerator OpenBreakout()
        {
            priorScene = SceneManager.GetActiveScene();
            randomState = Random.state;
            Random.InitState(41819);
            var settings = InputSystem.settings;
            priorEditorInputBehavior = settings.editorInputBehaviorInPlayMode;
            priorBackgroundBehavior = settings.backgroundBehavior;
            settings.editorInputBehaviorInPlayMode = InputSettings.EditorInputBehaviorInPlayMode.AllDeviceInputAlwaysGoesToGameView;
            settings.backgroundBehavior = InputSettings.BackgroundBehavior.IgnoreFocus;
            keyboard = InputSystem.AddDevice<Keyboard>();
            SceneManager.sceneLoaded += ActivateBreakout;
            yield return EditorSceneManager.LoadSceneAsyncInPlayMode(
                ScenePath, new LoadSceneParameters(LoadSceneMode.Additive));
            yield return WaitFor(() => breakoutScene.IsValid() && Bricks().Length > 0,
                "The Breakout scene did not start its board.");
            yield return null;
            originalBrickCount = Bricks().Length;
            originalScore = ScoreText();
            var balls = LiveBalls();
            Assert.That(balls, Has.Length.EqualTo(1), "A fresh board should start with one live ball.");
            originalBall = balls[0];
            paddle = SceneObjects().Single(item => item.CompareTag("Paddle"));
            yield return SendKey(Key.Space);
            yield return WaitFor(() => Body(originalBall).linearVelocity.sqrMagnitude > 1f,
                "Space did not launch the original ball.");
            ParkBall(originalBall, 5f);
        }

        [UnityTearDown]
        public IEnumerator CloseBreakout()
        {
            SceneManager.sceneLoaded -= ActivateBreakout;
            if (keyboard != null && keyboard.added) InputSystem.RemoveDevice(keyboard);
            InputSystem.settings.editorInputBehaviorInPlayMode = priorEditorInputBehavior;
            InputSystem.settings.backgroundBehavior = priorBackgroundBehavior;
            if (priorScene.isLoaded) SceneManager.SetActiveScene(priorScene);
            if (breakoutScene.IsValid() && breakoutScene.isLoaded) yield return SceneManager.UnloadSceneAsync(breakoutScene);
            Random.state = randomState;
        }

        [UnityTest]
        public IEnumerator DestroyedBricksCanDropOrLeaveNoPickup()
        {
            bool sawDrop = false;
            bool sawNoDrop = false;
            foreach (var brick in BrickTrials())
            {
                yield return StrikeBrick(brick);
                sawDrop |= lastDrop != null;
                sawNoDrop |= lastDrop == null;
                if (sawDrop && sawNoDrop) break;
            }
            Assert.That(sawDrop, Is.True, "A falling pickup never appeared after the seeded brick collisions.");
            Assert.That(sawNoDrop, Is.True, "Every sampled brick dropped a pickup.");
        }

        [UnityTest]
        public IEnumerator FallingPickupRequiresThePaddleAndLeavesExactlyThreeBalls()
        {
            yield return CatchPickup();
            yield return new WaitForFixedUpdate();
            var balls = LiveBalls();
            Assert.That(balls, Has.Length.EqualTo(3), "Catching the item must leave three live balls in total.");
            Assert.That(balls, Does.Contain(originalBall), "The original ball must remain in play.");
        }

        [UnityTest]
        public IEnumerator LosingTheOriginalBallDoesNotEndMultiball()
        {
            yield return CatchPickup();
            yield return LoseBallsOneAtATime();
            yield return WaitFor(GameOverShown,
                "The last ball fell out of play without ending the game.");
        }

        [UnityTest]
        public IEnumerator RestartRestoresTheBoardScoreAndOneIdleBall()
        {
            yield return CatchPickup();
            Assert.That(ScoreText(), Is.Not.EqualTo(originalScore), "Breaking a brick must have increased the displayed score.");
            Assert.That(Bricks().Length, Is.LessThan(originalBrickCount));
            var previousBalls = LiveBalls();
            for (int index = 0; index < previousBalls.Length; index++)
                PositionBody(previousBalls[index], new Vector2(-5f + index * 2.5f, LossY), Vector2.down);
            yield return WaitFor(GameOverShown, "The game did not reach its restart state.");
            yield return SendKey(Key.R);
            yield return WaitFor(() => !PanelVisible() && Bricks().Length == originalBrickCount,
                "The restart key did not reset the board and hide the result panel.");
            var balls = SceneObjects().Where(item => item.CompareTag("Ball")).ToArray();
            Assert.That(balls, Has.Length.EqualTo(1), "Restart must remove the additional balls.");
            Assert.That(Body(balls[0]).linearVelocity.sqrMagnitude, Is.LessThan(0.0001f), "The restart ball should be idle.");
            Assert.That(ScoreText(), Is.EqualTo(originalScore), "Restart must restore the starting score.");
            yield return SendKey(Key.Space);
            yield return WaitFor(() => Body(balls[0]).linearVelocity.sqrMagnitude > 1f,
                "The new ball could not be launched after restarting.");
        }

        private void ActivateBreakout(Scene scene, LoadSceneMode mode)
        {
            if (scene.path != ScenePath) return;
            breakoutScene = scene;
            SceneManager.SetActiveScene(scene);
        }

        private IEnumerable<GameObject> SceneObjects() => breakoutScene.GetRootGameObjects()
            .SelectMany(root => root.GetComponentsInChildren<Transform>())
            .Select(item => item.gameObject)
            .Where(item => item.activeInHierarchy);

        private GameObject[] LiveBalls() => SceneObjects()
            .Where(item => item.CompareTag("Ball") && item.transform.position.y > LossY + 0.5f).ToArray();

        private GameObject[] Bricks() => SceneObjects().Where(item => item.name.StartsWith("Brick_", StringComparison.Ordinal)).ToArray();

        private IEnumerable<GameObject> BrickTrials() => Bricks()
            .OrderBy(item => item.transform.position.y)
            .ThenBy(item => Mathf.Abs(item.transform.position.x))
            .Take(MaxBrickTrials);

        private string ScoreText() => SceneObjects().Single(item => item.name == "ScoreText").GetComponent<Text>().text;

        private bool PanelVisible() => SceneObjects().Any(item => item.name == "ResultPanel");

        private bool GameOverShown() => SceneObjects().Any(item => item.name == "ResultText" &&
            string.Equals(item.GetComponent<Text>().text.Trim(), "Game Over", StringComparison.OrdinalIgnoreCase));

        private static Rigidbody2D Body(GameObject item) => item.GetComponent<Rigidbody2D>();

        private static void PositionBody(GameObject item, Vector2 position, Vector2 velocity)
        {
            var body = Body(item);
            item.transform.position = new Vector3(position.x, position.y, item.transform.position.z);
            body.position = position;
            body.linearVelocity = velocity;
            Physics2D.SyncTransforms();
        }

        private static void ParkBall(GameObject ball, float x) =>
            PositionBody(ball, new Vector2(x, -1.7f), Vector2.zero);

        private void PositionPaddle(float x) =>
            PositionBody(paddle, new Vector2(x, Body(paddle).position.y), Vector2.zero);

        private IEnumerator SendKey(Key key)
        {
            InputSystem.QueueStateEvent(keyboard, new KeyboardState(key));
            yield return WaitFor(() => keyboard[key].isPressed, $"The virtual keyboard did not press {key}.");
            yield return null;
            InputSystem.QueueStateEvent(keyboard, new KeyboardState());
            yield return WaitFor(() => !keyboard[key].isPressed, $"The virtual keyboard did not release {key}.");
        }

        private IEnumerator StrikeBrick(GameObject brick)
        {
            lastDrop = null;
            Assert.That(brick != null, Is.True, "A prior strike unexpectedly removed the next brick.");
            Vector3 spawnNear = brick.transform.position;
            PositionPaddle(spawnNear.x >= 0f ? -6f : 6f);
            var previousObjects = SceneObjects().ToHashSet();
            float bottom = brick.GetComponent<Collider2D>().bounds.min.y;
            float radius = originalBall.GetComponent<Collider2D>().bounds.extents.y;
            PositionBody(originalBall, new Vector2(spawnNear.x, bottom - radius - 0.12f), Vector2.up * 7f);
            yield return WaitFor(() => brick == null, "The in-play ball did not physically destroy the brick.", 1.5f);
            ParkBall(originalBall, spawnNear.x >= 0f ? -4.5f : 4.5f);
            yield return new WaitForFixedUpdate();
            yield return null;
            lastDrop = SceneObjects().FirstOrDefault(item =>
                !previousObjects.Contains(item) && !item.CompareTag("Ball") &&
                Vector2.Distance(item.transform.position, spawnNear) < 0.9f &&
                (item.TryGetComponent<Collider2D>(out _) || item.TryGetComponent<SpriteRenderer>(out _)));
        }

        private IEnumerator CatchPickup()
        {
            foreach (var brick in BrickTrials())
            {
                yield return StrikeBrick(brick);
                if (lastDrop != null) break;
            }
            var drop = lastDrop;
            Assert.That(drop != null, Is.True, "No collectible appeared after the seeded brick collisions.");
            float initialY = drop.transform.position.y;
            yield return WaitFor(() => drop != null && drop.transform.position.y < initialY - 0.12f,
                "The collectible did not fall while the paddle was clear.");
            Assert.That(LiveBalls(), Has.Length.EqualTo(1), "The falling item granted multiball before the paddle reached it.");
            PositionPaddle(drop.transform.position.x);
            yield return WaitFor(() => (drop == null || !drop.activeInHierarchy) && LiveBalls().Length > 1,
                "The falling collectible reached the paddle without being consumed and creating extra balls.", 8f);
        }

        private IEnumerator LoseBallsOneAtATime()
        {
            var balls = LiveBalls().OrderBy(item => item == originalBall ? 0 : 1).ToArray();
            for (int index = 0; index < balls.Length; index++)
                ParkBall(balls[index], -5f + index * 2.5f);
            for (int lost = 0; lost < balls.Length; lost++)
            {
                PositionBody(balls[lost], new Vector2(7f, LossY), Vector2.down);
                for (int frame = 0; frame < 5; frame++) yield return null;
                if (lost == balls.Length - 1) continue;
                Assert.That(PanelVisible(), Is.False, "Losing a ball ended play while other balls remained.");
                Assert.That(LiveBalls(), Has.Length.EqualTo(balls.Length - lost - 1));
            }
        }

        private static IEnumerator WaitFor(Func<bool> condition, string failure, float seconds = 4f)
        {
            float deadline = Time.realtimeSinceStartup + seconds;
            while (!condition() && Time.realtimeSinceStartup < deadline) yield return null;
            Assert.That(condition(), Is.True, failure);
        }
    }
}
#endif
