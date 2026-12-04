use std::fs;

use darkknight_lib::cloud::relink::stamp_jpeg_master_uid;
use darkknight_lib::cloud::{
    compute_edit_hash, compute_master_uid, is_allowed_external_google_url,
};
use darkknight_lib::db::{CloudVaultSettings, PhotoPublishRecord};
use darkknight_lib::imaging::build_synthetic_cr3_fixture;
use darkknight_lib::models::EditSettings;

use crate::common::{create_colorful_rgb_image, encode_test_jpeg, setup_service};

#[test]
fn test_v063_cloud_settings_publish_state_and_smart_relink() {
    let (tmp, svc) = setup_service();

    // 1. Configure Google Drive Vault folder containing a synthetic Canon .CR3 negative
    let vault_dir = tmp.path().join("GoogleDrive_image_canon");
    fs::create_dir_all(&vault_dir).unwrap();
    let img = create_colorful_rgb_image(128, 96);
    let preview_jpg = encode_test_jpeg(&img, 90);
    let cr3_bytes = build_synthetic_cr3_fixture(false, &preview_jpg, &preview_jpg, 128, 96);
    let cr3_path = vault_dir.join("IMG_4200.CR3");
    fs::write(&cr3_path, &cr3_bytes).unwrap();

    let saved = svc
        .save_cloud_settings(CloudVaultSettings {
            vault_folder: Some(vault_dir.to_string_lossy().to_string()),
            auto_sync_vault_on_startup: true,
            auto_write_xmp_on_publish: true,
            google_client_id: Some("12345-test.apps.googleusercontent.com".to_string()),
            default_album_title: Some("R50 Keepers".to_string()),
            default_publish_format: "ultraHdrJpeg".to_string(),
        })
        .expect("save_cloud_settings must succeed");
    assert_eq!(saved.default_album_title.as_deref(), Some("R50 Keepers"));
    assert_eq!(saved.default_publish_format, "ultraHdrJpeg");

    // 2. Sync Drive Vault folder -> imports IMG_4200.CR3 cleanly
    let sync_res = svc
        .sync_drive_vault_folder()
        .expect("vault sync must succeed");
    assert_eq!(sync_res.imported_count, 1);
    let photo = sync_res
        .photos
        .first()
        .expect("must have imported photo")
        .clone();
    assert_eq!(photo.file_name, "IMG_4200.CR3");

    // 3. Record initial publish receipt -> is_modified == false
    let initial_hash = compute_edit_hash(&photo.edits);
    let master_uid = compute_master_uid(&photo);
    svc.save_photo_publish_state(&PhotoPublishRecord {
        photo_id: photo.id.clone(),
        provider: "google_photos".to_string(),
        media_item_id: "gp_item_v1".to_string(),
        product_url: "https://photos.google.com/lr/photo/v1".to_string(),
        album_id: Some("alb_1".to_string()),
        album_title: Some("R50 Keepers".to_string()),
        published_format: "ultraHdrJpeg".to_string(),
        edit_hash: initial_hash.clone(),
        master_uid: master_uid.clone(),
        published_at: "2026-12-05T01:00:00Z".to_string(),
        prev_product_url: None,
    })
    .unwrap();

    let states = svc.list_photo_publish_states().unwrap();
    assert_eq!(states.len(), 1);
    assert!(
        !states[0].is_modified,
        "freshly published photo must not be marked modified"
    );
    assert_eq!(states[0].prev_product_url, None);

    // 4. Modify photo edits -> list_photo_publish_states automatically reports is_modified == true
    let edited = EditSettings {
        exposure: 0.75,
        contrast: 15.0,
        ..Default::default()
    };
    svc.update_photo_edits(&photo.id, edited.clone()).unwrap();

    let states_after_edit = svc.list_photo_publish_states().unwrap();
    assert_eq!(states_after_edit.len(), 1);
    assert!(
        states_after_edit[0].is_modified,
        "edited photo must be flagged modified until re-published"
    );

    // 5. Re-publish new version -> prev_product_url automatically preserves v1 URL!
    let new_hash = compute_edit_hash(&edited);
    assert_ne!(initial_hash, new_hash);
    svc.save_photo_publish_state(&PhotoPublishRecord {
        photo_id: photo.id.clone(),
        provider: "google_photos".to_string(),
        media_item_id: "gp_item_v2".to_string(),
        product_url: "https://photos.google.com/lr/photo/v2".to_string(),
        album_id: Some("alb_1".to_string()),
        album_title: Some("R50 Keepers".to_string()),
        published_format: "ultraHdrJpeg".to_string(),
        edit_hash: new_hash,
        master_uid: master_uid.clone(),
        published_at: "2026-12-05T01:05:00Z".to_string(),
        prev_product_url: None,
    })
    .unwrap();

    let states_repub = svc.list_photo_publish_states().unwrap();
    assert!(!states_repub[0].is_modified);
    assert_eq!(
        states_repub[0].product_url,
        "https://photos.google.com/lr/photo/v2"
    );
    assert_eq!(
        states_repub[0].prev_product_url.as_deref(),
        Some("https://photos.google.com/lr/photo/v1")
    );

    // 6. Tier-1 Smart Relink: exported JPEG stamped with dk:MasterUid -> resolves straight to .CR3!
    let stamped_jpg = stamp_jpeg_master_uid(&preview_jpg, &master_uid, "IMG_4200.CR3");
    let export_t1 = tmp.path().join("downloaded_renamed_copy.jpg");
    fs::write(&export_t1, &stamped_jpg).unwrap();
    let relink_t1 = svc
        .relink_exported_file(&export_t1.to_string_lossy())
        .unwrap();
    assert!(relink_t1.matched);
    assert_eq!(relink_t1.match_tier, "provenance_uid");
    assert_eq!(
        relink_t1.matched_photo_id.as_deref(),
        Some(photo.id.as_str())
    );
    assert!(relink_t1.matched_is_raw);

    // 7. Tier-2 Smart Relink: stripped JPEG with matching stem (`IMG_4200_uhdr.jpg`) -> resolves to .CR3!
    let export_t2 = tmp.path().join("IMG_4200_uhdr.jpg");
    fs::write(&export_t2, &preview_jpg).unwrap();
    let relink_t2 = svc
        .relink_exported_file(&export_t2.to_string_lossy())
        .unwrap();
    assert!(relink_t2.matched);
    assert_eq!(relink_t2.match_tier, "exif_metadata");
    assert_eq!(
        relink_t2.matched_photo_id.as_deref(),
        Some(photo.id.as_str())
    );
    assert!(relink_t2.matched_is_raw);

    // 8. URL allowlist rejects non-Google / injection payloads
    assert!(is_allowed_external_google_url(
        "https://photos.google.com/lr/photo/abc123"
    ));
    assert!(is_allowed_external_google_url(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=123"
    ));
    assert!(!is_allowed_external_google_url(
        "https://evil.example.com/phish"
    ));
    assert!(!is_allowed_external_google_url(
        "https://photos.google.com/\"&calc"
    ));
}
