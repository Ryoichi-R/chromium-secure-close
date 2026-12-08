# 開発者向け

Chrome / Brave に読み込ませる拡張機能は `extension/` です。`lib/` は外部通信を持たない純粋ロジックとジャーナル、`popup/` と `options/` は `storage.local` のみを使うUIです。`delete_and_close` のwindow集合は通常・ポップアップだけで、`incognito: true` のシークレットウィンドウをpre/post snapshotから除外します。

## 追加機能

デスクトップ版ChromeまたはBraveのChromium 96以降が必要です。Chrome 96で追加された `browsingData.remove()` のPromiseを待ってからウィンドウを閉じます。Chromium 102以降では、一時的な操作IDを `storage.session` に保存し、同じブラウザーセッションでservice workerが再起動しても遅れて届いた終了通知を照合します。以前のエンジンでは起動中のworker内で照合します。

- 「安全」「標準」「完全（サイトデータ含む）」の3プリセットをpopup/optionsで選べます。プリセットは削除対象だけを変更し、期間・確認設定・ログイン維持リストは変更しません。
- optionsのログイン維持リストにはoriginを登録できます。Cookie・キャッシュ・サイトストレージだけが除外対象で、履歴・ダウンロード履歴・フォームデータは全体削除対象です。Cookieの保護範囲はregistrable domain単位になり得ます。
- ショートカット `Alt+Shift+C` は削除を開始せずpopupを開きます。競合時はChromeの `chrome://extensions/shortcuts`、Braveの `brave://extensions/shortcuts` で変更してください。
- 設定はschema v2で保存され、既存v1設定は認識済みfieldを維持して正規化されます。v2設定を保存したprofileへ旧v1版を戻すダウングレードは、維持リストが失われる可能性があるため対応しません。

ログイン維持リストの実行は、除外対応データと履歴・ダウンロード履歴・フォームデータを別々の削除stepへ分けます。途中失敗時は `partial` として記録し、ウィンドウを閉じません。

削除APIの `originTypes` は `{ unprotectedWeb: true }` に固定し、hosted appデータと他の拡張機能データを削除対象へ含めません。シークレット領域の閲覧データは対象外であり、シークレットウィンドウの終了も行いません。シークレットウィンドウを開始元にした「削除して閉じる」は拒否し、「削除のみ」を選択します。

popup/optionsの通常保存は変更fieldだけを最新settingsへpatchし、各controller内の書込みqueueで直列化します。Chrome storageにはcross-context CASがないため、完全同時writeのlast-writer-wins自体は保証範囲外です。

ChromeとBraveでは同じManifest V3 extension directoryを読み込めますが、閲覧データの保存・除外動作は専用profileで個別に受入確認してください。Brave内部ページ、Shields内部状態、Rewards関連データは保証対象外です。

## 検証

Node.js 22または24、PowerShell 7.4以上、Pester 5.7以上を使用します。対象フォルダを単独で取得した場合も、`project/`から固定済み依存をclean installして一式を検証できます。

```powershell
cd project
npm ci --ignore-scripts --no-audit --no-fund
npm run check
```

個別実行は`npm run build`、`npm test`、`npm run coverage`、`npm run verify:syntax`、`npm run verify:extension`、`npm run verify:policy`を使用します。coverage出力は`project/coverage/`に生成され、公開候補には含めません。

固定受入fixtureは `createAcceptanceSentinelPair({ port: 51730 })` で `127.0.0.1` と `::1` に同時bindし、一方でも失敗した場合は両listenerを停止して失敗します。

`vitest`と`@vitest/coverage-v8`は同一versionでproject-localな開発依存として固定します。実機受入では日常プロファイルを使わず、Chrome / Braveの完全な版・試験条件・結果を、配布物に含めないローカル受入記録へ記載します。非公開台帳は自動検証の前提ではありません。

## 実行前検証と表示

版の正本は `extension/manifest.json` です。`package.json` とlockfileの2か所も同版へ同期します。npm側は `private: true` を維持し、製品はベータ品質です。`npm run check` はbuild・構文検証・Vitest・coverage・静的ポリシー・Pesterを実行します。

- 生のsettingsを検証してから正規化します。未保存やv1の維持リスト欠落は移行可能ですが、v2では期間・確認設定・全削除種別・維持リストを必須とします。維持リストのnull、非配列、不正要素、100件超過も実行と通常保存を拒否します。削除APIやjournal更新より前に拒否し、破損した値を自動で空リストへ置換しません。
- 修復画面は正常originの候補と不正要素数を表示します。利用者が保持する全件を確認して保存します。101件以上は自動選別せず、100件以下への編集を求めます。復元できない値は再入力または確認付きリセットが必要です。修復直前の再読取で別画面の更新を検知した場合は再確認します。修復は実行を開始しません。
- 設定変更時は確認待ちを解除します。確定直前にも読取・比較し、backgroundでは同期的な実行ロック取得後に要求と保存値を照合します。不一致は `SETTINGS_CHANGED`、異常値は `SETTINGS_INVALID`、保存読取失敗は `SETTINGS_READ_FAILED` で副作用なしに拒否します。検証後の変更は次回に適用されます。
- 維持リストの削除は行番号ではなく正規化originを識別します。存在しない対象はno-opです。各画面内のqueueを越える完全同時書込は引き続きlast-writer-winsです。
- 読取専用 `GET_RUN_STATE` と `storage.onChanged` で開いている画面を更新します。実行中の画面だけ250ms間隔で再照会し、終了・照会失敗・画面破棄で停止します。UIの状態照会が失敗した場合は実行を保留します。backgroundの直接要求は実行ロックと設定検証で保護します。
- 項目別結果はjournalが観測した「完了確認」「失敗・結果不明」「未実行」を表示します。未記録・矛盾した項目は「結果未確認」です。API成功は実データの完全消去検査ではありません。

## 専用プロファイルの手動受入

通常プロファイルを使わず、ChromeとBraveそれぞれの使い捨てプロファイルへ試験版を読み込みます。ソース変更だけで実機受入済みとは扱いません。合成sentinelと試験プロファイルを再作成できる状態を復元手段とし、試験用フォルダも無断では削除しません。

1. ブラウザー完全版、読み込み元、試験日時・条件をローカル記録へ残す。
2. 標準で確認表示後に安全・期間・個別種別・確認設定を変更し、古い確認では実行されないことを確かめる。確認OFFでも常設の保証範囲説明を確認する。
3. optionsを2画面開き、origin追加後の既存行削除・連続削除・同一origin二重削除で対象以外が維持されることを確かめる。
4. sentinelで合成Cookie・Cache Storage・IndexedDB等を準備し、維持対象と削除対象を分ける。標準／完全、期間指定、削除のみ／削除して閉じるを確認する。実行中にpopupを開き直し、完了反映と復旧ボタン非表示を確かめる。
5. 専用プロファイルに不正なsettingsを合成投入し、通常保存・削除の拒否、修復取消・保存・変更競合を確認する。拒否前後のAPI呼出しとsentinel残存を記録する。
6. v1/v2設定と旧journal、最終ウィンドウの完了未確認表示を確認する。popupのスクロール・キーボード操作・長いorigin・結果表示も確認する。
7. 成功、失敗、未実施をブラウザーごとに記録する。実機未確認なら「コード検証完了・実機受入未完」とする。同期アカウントへの実ログインや同期停止は試験の必須条件にしない。

## 保証範囲

`incognito: "spanning"` を宣言していますが、シークレットウィンドウは削除前後の終了対象から除外します。シークレットウィンドウを開始元にした「削除して閉じる」は明示的に拒否し、「削除のみ」を利用します。

最終ウィンドウの `windows.remove()` が settle する前に worker が停止する可能性があるため、`closing_final_expected` は「終了処理へ移行した」ことだけを示す runnable/provisional 状態です。次回実行を不要にブロックせず、同一operationの観測結果だけを条件付きで精緻化します。

「完全」は対応する全項目の選択であり、期間と維持リストは適用されます。同期Cookieは再生成される場合があります。パスワード・ブックマーク・ダウンロード済みファイル本体は削除しません。すべてのログイン状態の消去、タブ復元の抑止、OSプロセス終了、物理媒体からの完全消去は保証しません。

仕様参照（2026-11-12確認）: [browsingData API](https://developer.chrome.com/docs/extensions/reference/api/browsingData)、[storage API](https://developer.chrome.com/docs/extensions/reference/api/storage)。

## ライセンス

このプロジェクトの第一者コードは[MIT License](../LICENSE)で公開します。
依存関係およびその他の第三者コンポーネントは、それぞれの権利者が定めるライセンスに従います。
