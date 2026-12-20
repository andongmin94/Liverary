import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerText } from "@liverary/shared/questionAnswers";

import { getQuestionAnswerHistory } from "./userInput.js";

// agy's ask_question submits 1-based option values that differ from the labels shown.
const numberedQuestion = {
  id: "q1",
  header: "Question 1",
  question: "What should happen next?",
  options: [
    { label: "Add focused tests", description: "Add focused tests", value: "1" },
    { label: "Refactor the module", description: "Refactor the module", value: "2" },
  ],
};

it("shows a reference from an answer stored before the context tag was renamed", () => {
  expect(
    getQuestionAnswerText(
      'Use [File: a.ts; ref=f1]\n\n<t3_context version="1">\n<context kind="file" id="f1">x</context>\n</t3_context>',
      numberedQuestion,
    ),
  ).toBe("Use [File: a.ts]");
});

describe("answers to questions whose option values differ from their labels", () => {
  it("shows the picked option labels, not the submitted values", () => {
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerHistory(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ).preview,
    ).toBe("Add focused tests");
  });
});
