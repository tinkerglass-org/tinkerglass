<script lang="ts">
  import ModCatalog from "#web/components/ModCatalog.svelte";
</script>

<svelte:head><title>tinkerglass — mods</title></svelte:head>

<section class="wrap stack page">
  <h1>Mods</h1>
  <ModCatalog browseAllWhenDisconnected />
</section>

<style>
  .page {
    padding-block: 32px 40px;
  }
</style>
