using System;
using System.Collections;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.InputSystem;
using UnityEngine.InputSystem.UI;
using UnityEngine.SceneManagement;
using UnityEngine.TestTools;
using UnityEngine.UI;
using Object = UnityEngine.Object;

namespace MainBreakoutAcceptance
{
    public sealed class RestartAcceptance : InputTestFixture
    {
        [UnityTest]
        public IEnumerator MouseClickRestarts()
        {
            var mouse = InputSystem.AddDevice<Mouse>();
            yield return StartGameOver();
            var module = EventSystem.current?.currentInputModule as InputSystemUIInputModule;
            Assert.That(module, Is.Not.Null, "the shipping canvas must receive pointer input");
            var button = GameObject.Find("Canvas").transform.Find("ResultPanel/RestartButton");
            Canvas.ForceUpdateCanvases();
            var rect = (RectTransform)button;
            var center = RectTransformUtility.WorldToScreenPoint(null, rect.TransformPoint(rect.rect.center));
            Assert.That(center.x, Is.InRange(1f, Screen.width - 1f));
            Assert.That(center.y, Is.InRange(1f, Screen.height - 1f));
            Set(mouse.position, center, queueEventOnly: true);
            yield return null;
            Press(mouse.leftButton, queueEventOnly: true);
            yield return null;
            Release(mouse.leftButton, queueEventOnly: true);
            yield return null;
            yield return null;
            AssertReset();
        }

        [UnityTest]
        public IEnumerator KeyboardRestarts()
        {
            var keyboard = InputSystem.AddDevice<Keyboard>();
            yield return StartGameOver();
            Press(keyboard.rKey, queueEventOnly: true);
            yield return null;
            Release(keyboard.rKey, queueEventOnly: true);
            yield return null;
            yield return null;
            AssertReset();
        }

        private static Type GameType(string name) => Type.GetType($"Breakout.{name}, Assembly-CSharp", true);
        private static Component GameController() => (Component)Object.FindAnyObjectByType(GameType("GameController"));
        private static string State() => GameType("GameController").GetProperty("State").GetValue(GameController()).ToString();

        private Scene gameScene;
        private Scene priorScene;
        [UnityTearDown]
        public IEnumerator Cleanup()
        {
            if (priorScene.isLoaded) SceneManager.SetActiveScene(priorScene);
            if (gameScene.IsValid() && gameScene.isLoaded) yield return SceneManager.UnloadSceneAsync(gameScene);
        }
        private IEnumerator StartGameOver()
        {
            priorScene = SceneManager.GetActiveScene();
            gameScene = SceneManager.CreateScene("RestartAcceptance_" + Guid.NewGuid().ToString("N"));
            SceneManager.SetActiveScene(gameScene);
            new GameObject("BreakoutBootstrap").AddComponent(GameType("Bootstrap"));
            yield return null;
            yield return null;
            var score = Object.FindAnyObjectByType(GameType("ScoreManager"));
            GameType("ScoreManager").GetMethod("AddScore").Invoke(score, new object[] { 10 });
            var bricks = GameObject.Find("Bricks").transform;
            Object.Destroy(bricks.GetChild(0).gameObject);
            var ball = GameObject.Find("Ball");
            ball.transform.position = new Vector3(0f, -7f, 0f);
            yield return null;
            yield return null;
            Assert.That(State(), Is.EqualTo("GameOver"));
            Assert.That(GameObject.Find("Canvas").transform.Find("ResultPanel").gameObject.activeSelf, Is.True);
            Assert.That(GameObject.Find("ScoreText").GetComponent<Text>().text, Is.EqualTo("Score: 10"));
            Assert.That(bricks.childCount, Is.EqualTo(47));
        }

        private static void AssertReset()
        {
            var canvas = GameObject.Find("Canvas");
            Assert.That(State(), Is.EqualTo("Ready"));
            Assert.That(canvas.transform.Find("ResultPanel").gameObject.activeSelf, Is.False);
            Assert.That(GameObject.Find("ScoreText").GetComponent<Text>().text, Is.EqualTo("Score: 0"));
            Assert.That(GameObject.Find("Bricks").transform.childCount, Is.EqualTo(48));
            var ball = GameObject.Find("Ball");
            Assert.That(GameType("Ball").GetProperty("Launched").GetValue(ball.GetComponent(GameType("Ball"))), Is.False);
            Assert.That(ball.GetComponent<Rigidbody2D>().linearVelocity, Is.EqualTo(Vector2.zero));
        }
    }
}
