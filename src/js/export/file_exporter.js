(() => {
  const runtime = globalThis.ZhihuExportRuntime;
  const {
    TYPE_CONFIGS,
    EXPORT_FILE_SETTINGS,
    createImagePlaceholder,
    createTimestamp,
    extractProfileUserIdFromUrl,
    normalizeMarkdownContent,
    sanitizeFileName,
    sleep
  } = runtime;

  const DEFAULT_FILE_SETTINGS = {
    IMAGE_FETCH_TIMEOUT_MS: 15000,
    MESSAGE_RESPONSE_TIMEOUT_MS: 20000,
    ZIP_BATCH_THRESHOLD_ITEMS: 1000,
    ZIP_BATCH_SIZE: 500,
    BATCH_DOWNLOAD_DELAY_MS: 600,
    ITEM_PROGRESS_INTERVAL: 10,
    ZIP_PROGRESS_INTERVAL_PERCENT: 5,
    YIELD_INTERVAL_MS: 0
  };

  const fileSettings = {
    ...DEFAULT_FILE_SETTINGS,
    ...(EXPORT_FILE_SETTINGS || {})
  };

  runtime.fileExporter = {
    getSetting(name) {
      return fileSettings[name];
    },

    yieldToBrowser() {
      return sleep(this.getSetting("YIELD_INTERVAL_MS"));
    },

    isExportActive(options = {}) {
      return typeof options.shouldContinue !== "function" || options.shouldContinue();
    },

    assertExportActive(options = {}) {
      if (this.isExportActive(options)) {
        return;
      }

      const error = new Error("导出已取消");
      error.isExportCancelled = true;
      throw error;
    },

    notifyBuildProgress(payload) {
      try {
        chrome.runtime.sendMessage({
          action: "exportBuildProgress",
          ...payload
        }, () => {
          // Popup 可能已关闭；吞掉 lastError，导出流程继续跑。
          void chrome.runtime.lastError;
        });
      } catch (error) {
        console.warn("发送导出文件进度失败:", error);
      }
    },

    sendRuntimeMessage(message, timeoutMs = this.getSetting("MESSAGE_RESPONSE_TIMEOUT_MS")) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const timerId = setTimeout(() => {
          settled = true;
          reject(new Error("后台响应超时"));
        }, timeoutMs);

        try {
          chrome.runtime.sendMessage(message, response => {
            if (settled) {
              return;
            }

            settled = true;
            clearTimeout(timerId);

            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }

            resolve(response);
          });
        } catch (error) {
          if (!settled) {
            settled = true;
            clearTimeout(timerId);
            reject(error);
          }
        }
      });
    },

    async fetchBlobWithTimeout(url, options = {}, timeoutMs = this.getSetting("IMAGE_FETCH_TIMEOUT_MS")) {
      const controller = new AbortController();
      const timerId = setTimeout(() => {
        controller.abort();
      }, timeoutMs);

      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }

        const blob = await response.blob();
        return {
          response,
          blob
        };
      } catch (error) {
        if (error?.name === "AbortError") {
          throw new Error("图片抓取超时");
        }

        throw error;
      } finally {
        clearTimeout(timerId);
      }
    },

    shouldNotifyItemProgress(current, total) {
      const interval = this.getSetting("ITEM_PROGRESS_INTERVAL");
      return current === 0 || current === total || current % interval === 0;
    },

    shouldNotifyZipProgress(percent, lastPercent) {
      const interval = this.getSetting("ZIP_PROGRESS_INTERVAL_PERCENT");
      return percent === 0 || percent === 100 || percent - lastPercent >= interval;
    },

    notifyMarkdownProgress(type, current, total, message) {
      this.notifyBuildProgress({
        type,
        current,
        total,
        message: message || `正在生成 Markdown ${current}/${total}`
      });
    },

    async fetchImageAsset(url) {
      if (!url) {
        return null;
      }

      try {
        const response = await this.sendRuntimeMessage({
          action: "fetchImageAsset",
          url
        });

        if (response?.success && response.base64Data) {
          return response;
        }

        if (String(response?.error || "").includes("超时")) {
          console.warn("后台抓取图片超时，已跳过:", response.error, url);
          return null;
        }
      } catch (error) {
        if (String(error?.message || "").includes("超时")) {
          console.warn("通过后台抓取图片超时，已跳过:", error, url);
          return null;
        }

        console.warn("通过后台抓取图片失败，尝试页面直接抓取:", error, url);
      }

      try {
        const { response: directResponse, blob } = await this.fetchBlobWithTimeout(url, {
          credentials: "omit"
        });
        const base64Data = await this.blobToBase64(blob);

        return {
          success: true,
          base64Data,
          contentType: blob.type,
          finalUrl: directResponse.url || url
        };
      } catch (error) {
        console.warn("页面直接抓取图片失败，已跳过:", error, url);
        return null;
      }
    },

    blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || "");
          resolve(result.includes(",") ? result.split(",")[1] : result);
        };
        reader.onerror = () => {
          reject(reader.error || new Error("读取图片 Blob 失败"));
        };
        reader.readAsDataURL(blob);
      });
    },

    resolveImageExtension(contentType, imageUrl) {
      const mimeType = String(contentType || "").split(";")[0].trim().toLowerCase();
      const mimeMap = {
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",
        "image/svg+xml": "svg",
        "image/avif": "avif"
      };

      if (mimeMap[mimeType]) {
        return mimeMap[mimeType];
      }

      try {
        const pathname = new URL(imageUrl, window.location.href).pathname;
        const match = pathname.match(/\.([a-zA-Z0-9]+)$/);
        if (match?.[1]) {
          return match[1].toLowerCase();
        }
      } catch (error) {
        console.warn("从图片地址推断扩展名失败:", error, imageUrl);
      }

      return "jpg";
    },

    formatMarkdownImage(image, fallbackAlt) {
      const altText = String(image?.alt || fallbackAlt || "图片")
        .replace(/[\r\n]+/g, " ")
        .replace(/\]/g, "\\]");
      const imagePath = String(image?.relativePath || image?.url || "");

      if (!imagePath) {
        return "";
      }

      return `![${altText}](${imagePath})`;
    },

    replaceImagePlaceholders(content, exportedImages) {
      let output = content || "";

      for (const [index, image] of exportedImages.entries()) {
        const markdownImage = this.formatMarkdownImage(image, `图片${index + 1}`);
        output = output.split(createImagePlaceholder(index)).join(markdownImage);
      }

      return normalizeMarkdownContent(output);
    },

    async appendImagesToZip(zip, id, images, progressContext = {}) {
      const exportedImages = [];

      if (!Array.isArray(images) || images.length === 0) {
        return exportedImages;
      }

      const imageFolder = zip.folder("images");

      for (const [index, image] of images.entries()) {
        this.assertExportActive(progressContext);

        if (
          progressContext.type &&
          progressContext.currentItem &&
          (index === 0 || index === images.length - 1)
        ) {
          this.notifyMarkdownProgress(
            progressContext.type,
            progressContext.currentItem,
            progressContext.totalItems,
            `${this.formatBatchPrefix(progressContext.batchIndex, progressContext.batchCount)}正在处理图片 ${progressContext.currentItem}/${progressContext.totalItems}`
          );
        }

        const imageAsset = await this.fetchImageAsset(image?.url);
        this.assertExportActive(progressContext);

        if (!imageAsset?.base64Data) {
          exportedImages.push({
            alt: image?.alt || `图片${index + 1}`,
            url: image?.url || ""
          });
          await this.yieldToBrowser();
          continue;
        }

        const extension = this.resolveImageExtension(
          imageAsset.contentType,
          imageAsset.finalUrl || image?.url
        );
        const imageFileName = `${id}_${index + 1}.${extension}`;
        imageFolder.file(imageFileName, imageAsset.base64Data, {
          base64: true
        });

        exportedImages.push({
          alt: image?.alt || `图片${index + 1}`,
          relativePath: `images/${imageFileName}`
        });

        await this.yieldToBrowser();
      }

      return exportedImages;
    },

    createExportBatches(items) {
      const totalItems = items.length;
      const threshold = Number(this.getSetting("ZIP_BATCH_THRESHOLD_ITEMS"));
      const batchSize = Number(this.getSetting("ZIP_BATCH_SIZE"));
      const shouldBatch =
        totalItems > threshold &&
        Number.isFinite(threshold) &&
        threshold > 0 &&
        Number.isFinite(batchSize) &&
        batchSize > 0;
      const resolvedBatchSize = shouldBatch ? Math.floor(batchSize) : Math.max(totalItems, 1);
      const batches = [];

      if (totalItems === 0) {
        return [{
          items: [],
          startIndex: 0,
          batchIndex: 1,
          batchCount: 1
        }];
      }

      for (let startIndex = 0; startIndex < totalItems; startIndex += resolvedBatchSize) {
        batches.push({
          items: items.slice(startIndex, startIndex + resolvedBatchSize),
          startIndex,
          batchIndex: batches.length + 1,
          batchCount: 0
        });
      }

      const batchCount = batches.length;
      batches.forEach(batch => {
        batch.batchCount = batchCount;
      });

      return batches;
    },

    formatBatchPrefix(batchIndex, batchCount) {
      return batchCount > 1 ? `第 ${batchIndex}/${batchCount} 个导出包，` : "";
    },

    buildExportFileName(type, extension, options = {}) {
      const timestamp = options.timestamp || createTimestamp();
      const userId = sanitizeFileName(extractProfileUserIdFromUrl() || "unknown_user");
      const batchSuffix =
        options.batchCount > 1
          ? `_part-${options.batchIndex}-of-${options.batchCount}`
          : "";

      return `${userId}_${type}_${timestamp}${batchSuffix}.${extension}`;
    },

    async appendMarkdownItemsToZip(zip, config, type, batch, totalItems, options = {}) {
      const { batchIndex, batchCount, startIndex } = batch;

      for (const [itemIndex, item] of batch.items.entries()) {
        this.assertExportActive(options);

        const currentItem = startIndex + itemIndex + 1;
        const { title, id, content, url, images } = config.readRecord(item);
        const fileName = `${id}_${sanitizeFileName(title)}.md`;
        const exportedImages = await this.appendImagesToZip(zip, id, images, {
          type,
          currentItem,
          totalItems,
          batchIndex,
          batchCount,
          shouldContinue: options.shouldContinue
        });
        const inlineImageIndexes = new Set();
        exportedImages.forEach((image, index) => {
          if (String(content || "").includes(createImagePlaceholder(index))) {
            inlineImageIndexes.add(index);
          }
        });
        const bodyContent = this.replaceImagePlaceholders(content, exportedImages);
        const lines = [
          `# ${title}`,
          "",
          `> ${config.itemLabel}ID: ${id}`,
          "",
          `> 链接: ${url}`,
          "",
          bodyContent,
          ""
        ];

        const appendixImages = exportedImages.filter((image, index) => !inlineImageIndexes.has(index));
        if (appendixImages.length > 0) {
          lines.push("## 图片", "");

          for (const [index, image] of appendixImages.entries()) {
            lines.push(this.formatMarkdownImage(image, `图片${index + 1}`), "");
          }
        }

        zip.file(fileName, lines.join("\n"));

        if (this.shouldNotifyItemProgress(currentItem, totalItems)) {
          this.notifyMarkdownProgress(
            type,
            currentItem,
            totalItems,
            `${this.formatBatchPrefix(batchIndex, batchCount)}正在生成 Markdown ${currentItem}/${totalItems}`
          );
        }

        await this.yieldToBrowser();
      }
    },

    async exportMarkdownBatch(type, config, batch, totalItems, timestamp, options = {}) {
      const zip = new JSZip();
      const { batchIndex, batchCount, startIndex } = batch;
      const batchPrefix = this.formatBatchPrefix(batchIndex, batchCount);

      this.assertExportActive(options);
      this.notifyMarkdownProgress(
        type,
        startIndex,
        totalItems,
        batchCount > 1
          ? `正在生成第 ${batchIndex}/${batchCount} 个导出包...`
          : `正在生成 Markdown 0/${totalItems}`
      );

      await this.appendMarkdownItemsToZip(zip, config, type, batch, totalItems, options);

      let lastZipProgress = -1;
      this.assertExportActive(options);
      this.notifyMarkdownProgress(
        type,
        Math.min(startIndex + batch.items.length, totalItems),
        totalItems,
        `${batchPrefix}正在压缩导出文件 0%`
      );
      const zipBlob = await zip.generateAsync({
        type: "blob",
        streamFiles: true
      }, metadata => {
        this.assertExportActive(options);

        const percent = Math.round(metadata?.percent || 0);
        if (!this.shouldNotifyZipProgress(percent, lastZipProgress)) {
          return;
        }

        lastZipProgress = percent;
        this.notifyMarkdownProgress(
          type,
          Math.min(startIndex + batch.items.length, totalItems),
          totalItems,
          `${batchPrefix}正在压缩导出文件 ${percent}%`
        );
      });

      this.assertExportActive(options);
      this.notifyMarkdownProgress(
        type,
        Math.min(startIndex + batch.items.length, totalItems),
        totalItems,
        `${batchPrefix}正在启动浏览器下载...`
      );
      this.downloadBlob(zipBlob, this.buildExportFileName(type, "zip", {
        timestamp,
        batchIndex,
        batchCount
      }));
    },

    async exportMarkdown(type, items, options = {}) {
      // 每条内容导出为单独 markdown，再整体打 zip；大量内容会自动分包，降低内存峰值。
      const config = TYPE_CONFIGS[type];
      const totalItems = items.length;
      const batches = this.createExportBatches(items);
      const timestamp = createTimestamp();

      this.assertExportActive(options);
      this.notifyMarkdownProgress(type, 0, totalItems);

      for (const batch of batches) {
        await this.exportMarkdownBatch(type, config, batch, totalItems, timestamp, options);

        if (batch.batchIndex < batch.batchCount) {
          await sleep(this.getSetting("BATCH_DOWNLOAD_DELAY_MS"));
        }
      }

      chrome.runtime.sendMessage({
        action: "exportFileCompleted",
        fileType: "markdown",
        count: items.length
      });
    },

    exportJSON(type, items) {
      const blob = new Blob([JSON.stringify(items)], {
        type: "application/json"
      });

      this.downloadBlob(blob, this.buildExportFileName(type, "json"));

      chrome.runtime.sendMessage({
        action: "exportFileCompleted",
        fileType: "json",
        count: items.length
      });
    },

    downloadBlob(blob, fileName) {
      // 内容脚本里只能通过临时 a 标签触发下载。
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileName;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();

      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 60000);
    }
  };
})();
