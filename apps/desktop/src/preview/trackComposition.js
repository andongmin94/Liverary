(() => {
  const finish = () => {
    globalThis.__liveraryPreviewComposition?.resolve();
    delete globalThis.__liveraryPreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__liveraryPreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
