import CategorySections from "./CategorySections";

function GardenTools({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="garden-tools"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default GardenTools;